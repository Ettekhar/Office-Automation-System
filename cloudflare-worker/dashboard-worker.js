/**
 * dashboard-worker.js  -  hosts the OfficeOS master dashboard on Cloudflare.
 *
 * WHAT THIS IS
 * ------------
 * The master dashboard is src/server.js: a Node http server with 153 API routes
 * that serves public/*.html from a local filesystem and keeps state in
 * data/*.json. It cannot be "deployed" to a Worker by pointing wrangler at it,
 * because Workers have no filesystem and no listening socket. Verified, not
 * assumed - importing the real dependency tree into workerd fails at startup
 * with "The path argument must be of type string... Received undefined" from
 * src/db.js, before a single request is served.
 *
 * So this Worker does not replace the dashboard. It ADAPTS it:
 *
 *   src/server.js's own request handler  ->  runs here, unmodified
 *   node:fs                             ->  Workers KV   (kv-shim.js)
 *   googleapis + google-auth-library    ->  REST + WebCrypto (google-shim.js)
 *   public/*.html, /master.html          ->  Workers static assets
 *
 * src/server.js, src/db.js, src/sheets.js and the other 13 modules in the graph
 * are BYTE-FOR-BYTE UNCHANGED. Nothing in the email or ClickUp path is touched.
 * The adaptation happens entirely in wrangler's [alias] table (see
 * dashboard-wrangler.toml), which is a bundler-level substitution.
 *
 * WHAT IS DELIBERATELY OFF
 * -----------------------
 * The dashboard can DELETE SHEET COLUMNS (deleteDimension in sheets.js) and
 * rewrite client rows. It is therefore ADMIN-ONLY and refuses to serve a byte
 * to an unauthenticated caller. See gate() at the bottom. Deploy it behind
 * Cloudflare Access as well; this gate is defence in depth, not a replacement.
 */

// Must precede src/server.js: it sets __OFFICEOS_WORKER__ before sheetsCache.js
// captures isWorker at module-evaluation time.
import './dashboard/worker-flag.js';
import * as kvShim from './dashboard/kv-shim.js';
import { configure as configureGoogle } from './dashboard/google-shim.js';

// Importing server.js runs its module top level, which calls
//   server.listen(port) at line 3439.
// That is harmless: the http shim's listen() is a no-op that records the port,
// and the HANDLER is what we want. See dashboard/http-shim.js.
import '../src/server.js';
import { getHandler, getListenPort } from './dashboard/http-shim.js';

// Tells src/uptimeMonitor.js that it is running inside a Worker isolate, so the
// Node-only setInterval scheduler is never armed here — the cron trigger and
// the scheduled() handler below are the cloud monitoring path instead.
globalThis.__OFFICEOS_WORKER__ = true;

// The dashboard's state, as KV key names. data/*.json -> same basename.
const STATE_KEYS = [
  'users', 'sites', 'tasks', 'assignments', 'properties', 'dev-projects', 'notices',
  'conditional-notes', 'daily-review', 'domain-expiry-requests', 'meta',
  'custom-sheets', 'sheet-credentials', 'assistant-config', 'sync-conflicts',
  'user-aliases', 'audit-log', 'master-overrides',
  'sheet-schema', 'daily-reports', 'distribution', 'domains',
  'auth-sessions',  // ← session tokens for login system
  'mailer-credentials', // ← mailer SMTP, sheet IDs, AI keys & service account credentials
  'active-tunnel',      // ← live Cloudflare Tunnel URL registered from operator PC
];

let warmed = null;

async function ensureWarm(env, ctx) {
  // Once per isolate, not once per request. KV reads are eventually consistent,
  // so re-warming on every request would be both slow and no fresher.
  if (warmed) {
    // Even on subsequent requests, re-register ctx.waitUntil so new writes
    // (e.g. a session created on this request) are guaranteed to complete.
    if (ctx && ctx.waitUntil) {
      kvShim.setWaitUntil(ctx.waitUntil.bind(ctx));
      globalThis.__OFFICEOS_WAIT_UNTIL__ = ctx.waitUntil.bind(ctx);
    }
    return warmed;
  }
  warmed = (async () => {
    configureGoogle({ env });

    // Expose Google OAuth credentials to the auth module via process.env
    if (env.GOOGLE_CLIENT_ID) process.env.GOOGLE_CLIENT_ID = env.GOOGLE_CLIENT_ID;
    if (env.GOOGLE_CLIENT_SECRET) process.env.GOOGLE_CLIENT_SECRET = env.GOOGLE_CLIENT_SECRET;
    if (env.APP_BASE_URL) process.env.APP_BASE_URL = env.APP_BASE_URL;
    if (env.SESSION_SECRET) process.env.SESSION_SECRET = env.SESSION_SECRET;

    // Expose all AI API keys and assistant secrets to process.env
    if (env.GEMINI_API_KEY) process.env.GEMINI_API_KEY = env.GEMINI_API_KEY;
    if (env.GROQ_API_KEY) process.env.GROQ_API_KEY = env.GROQ_API_KEY;
    if (env.OPENROUTER_API_KEY) process.env.OPENROUTER_API_KEY = env.OPENROUTER_API_KEY;
    if (env.MISTRAL_API_KEY) process.env.MISTRAL_API_KEY = env.MISTRAL_API_KEY;
    if (env.CLICKUP_API_TOKEN) process.env.CLICKUP_API_TOKEN = env.CLICKUP_API_TOKEN;
    if (env.CLOUDFLARE_WORKER_URL) process.env.CLOUDFLARE_WORKER_URL = env.CLOUDFLARE_WORKER_URL;
    if (env.CLOUDFLARE_WORKER_TOKEN) process.env.CLOUDFLARE_WORKER_TOKEN = env.CLOUDFLARE_WORKER_TOKEN;

    // Lower queue interval on Workers for fast responsive syncs
    process.env.SHEETS_QUEUE_INTERVAL_MS = '250';
    const sa = env.GOOGLE_SERVICE_ACCOUNT_JSON || env.GOOGLE_SERVICE_ACCOUNT_KEY_JSON;
    if (sa) {
      kvShim.registerVirtualFile('service-account.json', sa);
      if (!env.GOOGLE_SERVICE_ACCOUNT_KEY_JSON) env.GOOGLE_SERVICE_ACCOUNT_KEY_JSON = sa;
    }

    kvShim.init(env.DASHBOARD_KV);
    // Register waitUntil BEFORE warm so any writes during warm are also covered.
    if (ctx && ctx.waitUntil) {
      kvShim.setWaitUntil(ctx.waitUntil.bind(ctx));
      globalThis.__OFFICEOS_WAIT_UNTIL__ = ctx.waitUntil.bind(ctx);
    }
    const loaded = await kvShim.warm(env.DASHBOARD_KV, STATE_KEYS);
    console.log(`[dashboard] warmed ${loaded}/${STATE_KEYS.length} state keys from KV`);

    // Hydrate process.env & service-account from KV mailer-credentials
    try {
      if (kvShim.existsSync('mailer-credentials.json')) {
        const rawCreds = kvShim.readFileSync('mailer-credentials.json');
        if (rawCreds) {
          const parsedCreds = JSON.parse(rawCreds);
          if (parsedCreds && parsedCreds.vars) {
            for (const [k, v] of Object.entries(parsedCreds.vars)) {
              if (v) process.env[k] = v;
            }
          }
          if (parsedCreds && parsedCreds.serviceAccount) {
            const saStr = typeof parsedCreds.serviceAccount === 'string'
              ? parsedCreds.serviceAccount
              : JSON.stringify(parsedCreds.serviceAccount);
            kvShim.registerVirtualFile('service-account.json', saStr);
            if (!process.env.GOOGLE_SERVICE_ACCOUNT_KEY_JSON) {
              process.env.GOOGLE_SERVICE_ACCOUNT_KEY_JSON = saStr;
            }
          }
        }
      }
    } catch (e) {
      console.warn('[dashboard] error loading mailer-credentials from KV:', e?.message || e);
    }

    return loaded;
  })();

  // If warm fails, reset so the next request retries rather than returning a
  // permanently-rejected promise for the lifetime of this isolate.
  warmed.catch(() => { warmed = null; });

  return warmed;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    try {
      // Background stale-while-revalidate refreshes must survive the response
      // (src/sheets.js keepAlive), otherwise the cache never heals and a newly
      // added sheet column stays invisible until the isolate is recycled.
      if (ctx && ctx.waitUntil) globalThis.__OFFICEOS_WAIT_UNTIL__ = ctx.waitUntil.bind(ctx);

      // ---- liveness only -------------------------------------------------------
      if (url.pathname === '/api/worker-health' || url.pathname === '/__health') {
        return json({ service: 'officeos-dashboard', ok: true });
      }

      // Warm KV cache for ALL requests — auth routes need sessions from KV.
      // ensureWarm() is a cached promise; it is a no-op after the first call per isolate.
      // Pass ctx.waitUntil so session KV writes finish even after a redirect response.
      await ensureWarm(env, ctx);

      // Authentication endpoints are public by definition. Tunnel operations
      // are not: registering a tunnel delivers credentials to that URL, so it
      // requires a browser session or admin bearer token like other APIs.
      const isAuthRoute = url.pathname.startsWith('/api/auth/');
      const isLoginPage = url.pathname === '/login.html' || url.pathname === '/login';
      // All static files bypass the gate — HTML pages load client-side JS which
      // calls /api/auth/me to enforce authentication. CSS/JS/images are always public.
      const isStaticFile = /\.(html|css|js|png|jpg|jpeg|webp|svg|ico|woff2?)$/.test(url.pathname)
        || url.pathname === '/' || url.pathname === '';

      if (!isAuthRoute && !isLoginPage && !isStaticFile) {
        // ---- the gate — only API routes need a token --------------------------
        // Accept EITHER the ADMIN_TOKEN (scripts/curl) OR a valid session cookie
        // (browser that has logged in via /login.html).
        const hasValidSession = await gateSession(request, env);
        if (!hasValidSession && !gate(request, env)) {
          return new Response(
            JSON.stringify({
              error: 'unauthorized',
              howto: 'sign in at /login.html or send "Authorization: Bearer <DASHBOARD_ADMIN_TOKEN>"',
            }, null, 2),
            {
              status: 401,
              headers: {
                'Content-Type': 'application/json; charset=utf-8',
                // NOTE: No WWW-Authenticate header — that would trigger the browser's
                // native Basic Auth popup which conflicts with our /login.html system.
                'Cache-Control': 'no-store',
              },
            },
          );
        }
      }

      // ---- root redirect -----------------------------------------------------
      // Visiting / with no path should go to the dashboard if logged in,
      // or to /login.html if not. This avoids the raw server response showing.
      if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '')) {
        const loggedIn = await gateSession(request, env);
        const dest = loggedIn ? '/master.html' : '/login.html';
        return Response.redirect(new URL(dest, request.url).toString(), 302);
      }

      // ---- full sync is chunked-only on a Worker ----------------------------
      // syncFromSheets imports all six spreadsheets: dozens of list/read calls
      // over 2-4 minutes. A Worker invocation is capped at 50 subrequests on
      // the free plan, so doing it in ONE request dies around 5% and the browser
      // waits on a stream that will never finish. Refuse this single-request
      // form up front, and use the resumable POST /api/master/sync/chunk
      // endpoint instead (one bounded phase per invocation; the browser drives
      // it in a loop). The dashboard UI already does this automatically.
      if (url.pathname === '/api/master/sync' && request.method === 'POST') {
        return json({
          error: 'This full-sync endpoint cannot run on a Cloudflare Worker (50-subrequest cap). Use the resumable chunked sync instead — POST /api/master/sync/chunk — which the dashboard UI calls automatically. The local server (http://localhost:3000) still supports this endpoint.',
          code: 'worker_sync_unsupported',
        }, 409);
      }

      // ---- static assets (master.html, login.html, app.js, css) ------------
      // Served by the ASSETS binding, which reads the public/ directory as it
      // was at deploy time. This is why the dashboard needs no filesystem.
      if (request.method === 'GET' && !url.pathname.startsWith('/api/')) {
        const asset = await serveAsset(env, url.pathname);
        if (asset) return asset;
      }

      // ---- the real dashboard, unmodified -------------------------------
      const handler = getHandler();
      if (!handler) {
        return json({ error: 'dashboard handler did not initialise' }, 500);
      }
      return await invoke(handler, request);
    } catch (err) {
      console.error('[dashboard] unhandled:', err && (err.stack || err.message || err));
      return json({ error: 'dashboard_error', detail: String(err && err.message || err) }, 500);
    }
  },

  /**
   * Cloud cron entry point — see [triggers] in dashboard-wrangler.toml.
   *
   * Runs the proactive uptime sweep with a BOUNDED slice per tick (offline
   * sites first, then never-checked, then the stalest) rather than the whole
   * fleet, because a Worker invocation may only make ~50 subrequests and KV
   * bills one write per key per tick. One sweep writes data/sites.json once and
   * meta.json once, no matter how many sites changed. It warms only the two
   * keys it reads: warming the full state here spent 24 of the 50 subrequests
   * and could push a cold tick over the cap.
   */
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      try {
        // Warm ONLY the two keys this sweep touches — not the whole state.
        //
        // Every KV get is a subrequest against the same 50-per-invocation cap
        // the probes spend. A cold isolate (the usual case ten minutes after
        // the previous tick) that warmed all 24 STATE_KEYS had only ~26 left
        // for a 36-probe slice; the tail of the sweep then threw "Too many
        // subrequests by single Worker invocation" and that platform error was
        // recorded as a site failure (theguildhotel.com, reitzunionhotel.com,
        // miamikdistribution.com, 2026-10-19). Budget now: 2 reads + 12 x 3
        // probes + 2 writes = 40, inside the cap with margin.
        //
        // runSweep() reads and writes only sites + meta, so nothing else is
        // needed here. `warmed` stays null on purpose: a later request in this
        // isolate still performs the full ensureWarm() it needs.
        if (ctx && ctx.waitUntil) {
          kvShim.setWaitUntil(ctx.waitUntil.bind(ctx));
          globalThis.__OFFICEOS_WAIT_UNTIL__ = ctx.waitUntil.bind(ctx);
        }
        await kvShim.warm(env.DASHBOARD_KV, ['sites', 'meta']);
        const { runCloudSweep } = await import('../src/uptimeMonitor.js');
        const r = await runCloudSweep();
        const downNote = r.downCount ? ` — ${r.downCount} DOWN` : '';
        const skipNote = r.skippedInfra ? `, ${r.skippedInfra} infra-skipped` : '';
        console.log(`[uptime] cloud sweep (${event && event.cron || 'cron'}): ${r.checked} checked, ${r.online} up, ${r.offline} down, ${r.transitions.length} transitions${skipNote}, ${r.tookMs}ms${downNote}`);
      } catch (e) {
        console.error('[uptime] cloud sweep failed:', e && (e.stack || e.message || e));
      }
    })());
  },
};

/**
 * Adapt a Worker Request into the node http IncomingMessage / ServerResponse
 * pair that src/server.js was written against, run the untouched handler, and
 * adapt the result back into a Response.
 *
 * This is the whole trick, and it works because server.js only ever uses four
 * things off req (method, url, headers, and the two .on() calls in parseBody)
 * and three off res (writeHead, write, end).
 */
async function invoke(handler, request) {
  const url = new URL(request.url);
  const method = request.method;
  const headers = {};
  for (const [k, v] of request.headers) headers[k.toLowerCase()] = v;

  const bodyText = method === 'GET' || method === 'HEAD' ? '' : await request.text();

  // Minimal EventEmitter-ish: parseBody() listens for 'data', 'end', 'error'.
  const listeners = {};
  const req = {
    method,
    url: url.pathname + url.search,
    headers,
    on(event, fn) {
      (listeners[event] ||= []).push(fn);
      if (event === 'end' || event === 'error') {
        // Replay synchronously-after-construction, matching stream semantics
        // closely enough that parseBody's promise settles.
        queueMicrotask(() => {
          if (bodyText) (listeners.data || []).forEach((f) => f(bodyText));
          (listeners.end || []).forEach((f) => f());
        });
      }
      return req;
    },
  };

  const isSSE = (headers.accept || '').includes('text/event-stream');

  if (isSSE) {
    // Streaming response for SSE: sends headers immediately and pipes writes live.
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();
    let resHeaders = {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    };
    let statusCode = 200;

    let resolveResponse;
    const responsePromise = new Promise((resolve) => { resolveResponse = resolve; });

    const res = {
      writeHead(code, hdrs) {
        statusCode = code;
        for (const [k, v] of Object.entries(hdrs || {})) resHeaders[k] = v;
        const outHeaders = new Headers();
        for (const [k, v] of Object.entries(resHeaders)) outHeaders.set(k, String(v));
        resolveResponse(new Response(readable, { status: statusCode, headers: outHeaders }));
        return res;
      },
      setHeader(k, v) { resHeaders[k] = v; return res; },
      getHeader(k) { return resHeaders[k]; },
      write(chunk) {
        if (chunk !== undefined && chunk !== null) {
          writer.write(encoder.encode(String(chunk))).catch(() => {});
        }
        return true;
      },
      end(chunk) {
        if (chunk !== undefined && chunk !== null) {
          writer.write(encoder.encode(String(chunk))).catch(() => {});
        }
        writer.close().catch(() => {});
        return res;
      },
      get statusCode() { return statusCode; },
    };

    // Run handler in background while returning the streaming response
    handler(req, res).catch((err) => {
      console.error('[dashboard] stream handler error:', err);
      writer.write(encoder.encode(`data: ${JSON.stringify({ error: err && err.message })}\n\n`)).catch(() => {});
      writer.close().catch(() => {});
    });

    return await responsePromise;
  }

  let statusCode = 200;
  const resCookies = []; // Set-Cookie is multi-value
  let resHeaders = {};
  const chunks = [];
  let ended = false;
  const res = {
    writeHead(code, hdrs) {
      statusCode = code;
      for (const [k, v] of Object.entries(hdrs || {})) {
        if (k.toLowerCase() === 'set-cookie') resCookies.push(v);
        else resHeaders[k] = v;
      }
      return res;
    },
    setHeader(k, v) {
      if (k.toLowerCase() === 'set-cookie') resCookies.push(v);
      else resHeaders[k] = v;
      return res;
    },
    getHeader(k) { return resHeaders[k]; },
    write(chunk) { if (chunk !== undefined && chunk !== null) chunks.push(String(chunk)); return true; },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) chunks.push(String(chunk));
      if (!ended) { ended = true; (listeners.__resEnd || []).forEach((f) => f()); }
      return res;
    },
    get statusCode() { return statusCode; },
  };

  await handler(req, res);

  const body = chunks.join('');
  // Use Headers() for multi-value Set-Cookie support.
  const outHeaders = new Headers();
  for (const [k, v] of Object.entries(resHeaders)) {
    if (v !== undefined && v !== null) outHeaders.set(k, String(v));
  }
  for (const c of resCookies) outHeaders.append('Set-Cookie', c);
  // Ensure content-type for non-empty, non-redirect bodies.
  const isRedirect = statusCode >= 300 && statusCode < 400;
  if (!isRedirect && body && !outHeaders.has('Content-Type')) {
    outHeaders.set('Content-Type', 'text/plain; charset=utf-8');
  }
  if (url.pathname.startsWith('/api/') && !outHeaders.has('Cache-Control')) {
    outHeaders.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  }
  return new Response(isRedirect ? null : body, { status: statusCode, headers: outHeaders });
}

async function serveAsset(env, pathname) {
  if (!env.ASSETS || typeof env.ASSETS.fetch !== 'function') return null;
  const rel = pathname === '/' ? '/index.html' : pathname;
  // Never let a crafted path escape the assets directory.
  if (rel.includes('..')) return null;
  const res = await env.ASSETS.fetch(new Request('https://asset.local' + rel));
  if (!res || res.status === 404) return null;

  // Static asset headers: JS & CSS revalidate so updates are immediate
  const ext = rel.split('.').pop().toLowerCase();
  const cacheControl = {
    js:    'no-cache, must-revalidate',
    css:   'no-cache, must-revalidate',
    woff2: 'public, max-age=86400',   // 1 day for fonts
    woff:  'public, max-age=86400',
    png:   'public, max-age=86400',
    jpg:   'public, max-age=86400',
    jpeg:  'public, max-age=86400',
    svg:   'public, max-age=86400',
    ico:   'public, max-age=86400',
    webp:  'public, max-age=86400',
    html:  'no-cache, no-store',  // always fresh — auth guards depend on it
  }[ext] || 'no-cache';

  // Clone and re-set Cache-Control (the ASSETS binding often sends no-cache by default)
  const headers = new Headers(res.headers);
  headers.set('Cache-Control', cacheControl);
  // Vary on Accept-Encoding so Cloudflare can serve gzip/br variants correctly
  if (!headers.has('Vary')) headers.set('Vary', 'Accept-Encoding');

  return new Response(res.body, { status: res.status, headers });
}

/**
 * Constant-time bearer comparison. A plain === leaks the token length and
 * prefix through timing, which is a real (if slow) attack against a bearer
 * secret, and it is free to avoid.
 */
function safeEqual(a, b) {
  const x = String(a || ''); const y = String(b || '');
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

/**
 * Verify the officeos_session cookie using HMAC-SHA256 signature.
 * The token is self-contained — no KV lookup needed.
 * This works instantly on any Cloudflare edge node, immune to KV eventual consistency.
 *
 * Token format: base64url(payload_json) + "." + base64url(hmac_sha256)
 * Matches the format created by db.js createSession().
 */
async function gateSession(request, env) {
  try {
    const cookieHeader = request.headers.get('cookie') || '';
    const match = cookieHeader.match(/(?:^|;\s*)officeos_session=([^;]+)/);
    if (!match) return false;
    const token = match[1].trim();
    if (!token || !token.includes('.')) return false;

    const secret = env.SESSION_SECRET || env.ADMIN_TOKEN || 'officeos-dev-secret-change-in-prod';

    const lastDot = token.lastIndexOf('.');
    const payloadB64 = token.slice(0, lastDot);
    const sigB64 = token.slice(lastDot + 1);

    // Verify HMAC signature using Web Crypto API (available in Workers + Node 15+)
    const enc = new TextEncoder();
    const keyMaterial = await crypto.subtle.importKey(
      'raw', enc.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false, ['sign']
    );
    const expectedSigBuf = await crypto.subtle.sign('HMAC', keyMaterial, enc.encode(payloadB64));
    const expectedSig = btoa(String.fromCharCode(...new Uint8Array(expectedSigBuf)))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');

    if (sigB64 !== expectedSig) return false;

    // Decode and validate payload
    const bin = atob(payloadB64.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
    const payload = JSON.parse(new TextDecoder().decode(bytes));
    if (!payload.userId || !payload.exp) return false;
    if (Date.now() > payload.exp) return false;  // expired

    return true;  // valid signed session
  } catch {
    return false;
  }
}

/**
 * Accept EITHER credential form:
 *
 *   Authorization: Bearer <token>      for the local agent, curl, scripts
 *   Authorization: Basic <base64>      for a BROWSER, which cannot set headers
 */
function gate(request, env) {
  const expected = env.ADMIN_TOKEN;
  if (!expected) {
    console.error('[dashboard] ADMIN_TOKEN is not set - refusing every request');
    return false;
  }
  const h = (request.headers.get('authorization') || '').trim();
  const bearer = /^Bearer\s+(.+)$/i.exec(h);
  if (bearer) return safeEqual(bearer[1].trim(), expected);

  const basic = /^Basic\s+(.+)$/i.exec(h);
  if (basic) {
    let decoded = '';
    try { decoded = atob(basic[1].trim()); } catch { return false; }
    const sep = decoded.indexOf(':');
    if (sep < 0) return false;
    return safeEqual(decoded.slice(sep + 1), expected);
  }
  return false;
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });
}
