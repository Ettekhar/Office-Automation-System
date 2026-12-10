# ============================================================
#  Maintenance Mailer - Auto Installer
#  Run this on any Windows PC to install & launch the mailer.
#
#  Basic (Setup Wizard on first run):
#    irm https://raw.githubusercontent.com/Ettekhar/Office-Automation-System/main/install.ps1 | iex
#
#  With credentials baked in (from the dashboard "Generate Command" button):
#    $env:MAILER_CREDS='<base64>'; irm https://...install.ps1 | iex
# ============================================================

$REPO_URL    = "https://github.com/Ettekhar/Office-Automation-System.git"
$NODE_URL    = "https://nodejs.org/dist/v20.18.0/node-v20.18.0-x64.msi"
$NODE_MSI    = "$env:TEMP\node-installer.msi"

function Write-Step($msg) { Write-Host ""; Write-Host "  >> $msg" -ForegroundColor Cyan }
function Write-OK($msg)   { Write-Host "    [OK] $msg" -ForegroundColor Green }
function Write-Warn($msg) { Write-Host "    [!]  $msg" -ForegroundColor Yellow }
function Write-Fail($msg) { Write-Host "    [X]  $msg" -ForegroundColor Red }
function Write-Utf8NoBom($path, $text) {
    [System.IO.File]::WriteAllText($path, $text, (New-Object System.Text.UTF8Encoding($false)))
}

Clear-Host
Write-Host ""
Write-Host "  ========================================================" -ForegroundColor Magenta
Write-Host "          MAINTENANCE MAILER - AUTO INSTALLER             " -ForegroundColor Magenta
Write-Host "  ========================================================" -ForegroundColor Magenta
Write-Host ""

# -- Step 0: Determine Target Directory ----------------------
# If current folder is already the project, use it!
$currentDir = (Get-Location).Path
$isCurrentDirProject = (Test-Path "$currentDir\src\server.js") -and (Test-Path "$currentDir\package.json")

if ($isCurrentDirProject) {
    $INSTALL_DIR = $currentDir
    Write-Host "  [DIR] Using existing project folder: $INSTALL_DIR" -ForegroundColor Gray
} else {
    $INSTALL_DIR = "$env:USERPROFILE\maintenance-mailer"
}

# -- Detect baked-in credentials -----------------------------
$hasCreds = $env:MAILER_CREDS -and $env:MAILER_CREDS.Length -gt 10
if ($hasCreds) {
    Write-Host "  [KEY] Credentials detected - setup wizard will be skipped." -ForegroundColor Green
    Write-Host ""
}

# -- Step 1: Check / Install Node.js -------------------------
Write-Step "Checking Node.js..."

$nodeInstalled = $false
try {
    $nodeVer = & node --version 2>$null
    if ($LASTEXITCODE -eq 0 -and $nodeVer) { Write-OK "Node.js found: $nodeVer"; $nodeInstalled = $true }
} catch {}

if (-not $nodeInstalled) {
    Write-Warn "Node.js not found. Downloading installer..."
    try {
        Invoke-WebRequest -Uri $NODE_URL -OutFile $NODE_MSI -UseBasicParsing
        Write-Host "    Installing Node.js (this may take a minute)..." -ForegroundColor Gray
        Start-Process msiexec.exe -ArgumentList "/i `"$NODE_MSI`" /quiet /norestart" -Wait
        Remove-Item $NODE_MSI -Force -ErrorAction SilentlyContinue
        $env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" +
                    [System.Environment]::GetEnvironmentVariable("Path","User")
        $nodeVer = & node --version 2>$null
        Write-OK "Node.js installed: $nodeVer"
    } catch {
        Write-Fail "Failed to install Node.js automatically."
        Write-Host "  Please install manually from: https://nodejs.org" -ForegroundColor Yellow
        Read-Host "  Press Enter to open nodejs.org"
        Start-Process "https://nodejs.org/en/download"
        exit 1
    }
}

# -- Step 2: Check Git ---------------------------------------
Write-Step "Checking Git..."
$gitInstalled = $false
try {
    $gitVer = & git --version 2>$null
    if ($LASTEXITCODE -eq 0 -and $gitVer) { Write-OK "Git found: $gitVer"; $gitInstalled = $true }
} catch {}
if (-not $gitInstalled) { Write-Warn "Git not found - will download via ZIP if needed." }

# -- Step 3: Check / Download / Update project ---------------
Write-Step "Setting up project at: $INSTALL_DIR"

$projectFilesExist = (Test-Path "$INSTALL_DIR\src\server.js") -and (Test-Path "$INSTALL_DIR\package.json")

if ($projectFilesExist) {
    Write-OK "Project files already exist - updating code."
    if (Test-Path "$INSTALL_DIR\.git") {
        Write-Host "    Fetching latest code from GitHub..." -ForegroundColor Gray
        try {
            & git -C $INSTALL_DIR fetch --quiet origin 2>$null | Out-Null
            # Force the working tree to match main. Local/stale edits used to make
            # 'pull --ff-only' abort silently, leaving the OLD code running. The
            # code is the source of truth here; data is re-synced from the cloud.
            & git -C $INSTALL_DIR reset --hard origin/main 2>$null | Out-Null
            if ($LASTEXITCODE -eq 0) { Write-OK "Project updated to latest (origin/main)" }
            else { Write-Warn "git update returned $LASTEXITCODE - continuing with current files" }
        } catch { Write-Warn "git update failed: $_" }
    } else {
        Write-Warn "No .git folder found - cannot self-update; using existing files."
    }
} elseif ($gitInstalled) {
    Write-Host "    Cloning from GitHub..." -ForegroundColor Gray
    try {
        & git clone --quiet $REPO_URL $INSTALL_DIR 2>$null
        if ($LASTEXITCODE -ne 0 -or (-not (Test-Path "$INSTALL_DIR\package.json"))) {
            throw "git clone failed"
        }
        Write-OK "Project cloned successfully"
    } catch {
        Write-Warn "Git clone failed - trying ZIP download fallback..."
        $ZIP_URL     = "https://github.com/Ettekhar/Office-Automation-System/archive/refs/heads/main.zip"
        $ZIP_FILE    = "$env:TEMP\mailer-main.zip"
        $EXTRACT_DIR = "$env:TEMP\mailer-extract"
        try {
            Invoke-WebRequest -Uri $ZIP_URL -OutFile $ZIP_FILE -UseBasicParsing
            if (Test-Path $EXTRACT_DIR) { Remove-Item $EXTRACT_DIR -Recurse -Force -ErrorAction SilentlyContinue }
            Expand-Archive -Path $ZIP_FILE -DestinationPath $EXTRACT_DIR -Force
            $extracted = Get-ChildItem $EXTRACT_DIR | Select-Object -First 1
            if (-not (Test-Path $INSTALL_DIR)) { New-Item -ItemType Directory -Path $INSTALL_DIR -Force | Out-Null }
            Copy-Item "$($extracted.FullName)\*" $INSTALL_DIR -Recurse -Force
            Remove-Item $ZIP_FILE    -Force -ErrorAction SilentlyContinue
            Remove-Item $EXTRACT_DIR -Recurse -Force -ErrorAction SilentlyContinue
            Write-OK "Project downloaded via ZIP"
        } catch { Write-Fail "Download failed: $_"; Read-Host "Press Enter to exit"; exit 1 }
    }
} else {
    $ZIP_URL     = "https://github.com/Ettekhar/Office-Automation-System/archive/refs/heads/main.zip"
    $ZIP_FILE    = "$env:TEMP\mailer-main.zip"
    $EXTRACT_DIR = "$env:TEMP\mailer-extract"
    Write-Host "    Downloading ZIP from GitHub..." -ForegroundColor Gray
    try {
        Invoke-WebRequest -Uri $ZIP_URL -OutFile $ZIP_FILE -UseBasicParsing
        if (Test-Path $EXTRACT_DIR) { Remove-Item $EXTRACT_DIR -Recurse -Force -ErrorAction SilentlyContinue }
        Expand-Archive -Path $ZIP_FILE -DestinationPath $EXTRACT_DIR -Force
        $extracted = Get-ChildItem $EXTRACT_DIR | Select-Object -First 1
        if (-not (Test-Path $INSTALL_DIR)) { New-Item -ItemType Directory -Path $INSTALL_DIR -Force | Out-Null }
        Copy-Item "$($extracted.FullName)\*" $INSTALL_DIR -Recurse -Force
        Remove-Item $ZIP_FILE    -Force -ErrorAction SilentlyContinue
        Remove-Item $EXTRACT_DIR -Recurse -Force -ErrorAction SilentlyContinue
        Write-OK "Project downloaded via ZIP"
    } catch { Write-Fail "Download failed: $_"; Read-Host "Press Enter to exit"; exit 1 }
}

# -- Step 4: npm install --------------------------------------
Write-Step "Checking Node.js dependencies..."
$nmDir = Join-Path $INSTALL_DIR "node_modules"
if (-not (Test-Path $nmDir)) {
    Write-Host "    Running npm install (this only happens once)..." -ForegroundColor Gray
    Push-Location $INSTALL_DIR
    & npm install --no-audit --no-fund 2>$null | Out-Null
    Pop-Location
    Write-OK "Dependencies installed"
} else {
    Write-OK "Dependencies already installed"
}

# -- Step 5: Inject credentials (if baked in) ----------------
if ($hasCreds) {
    Write-Step "Injecting credentials..."
    try {
        $decoded = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($env:MAILER_CREDS))
        $creds   = $decoded | ConvertFrom-Json

        # Write service-account.json if included
        $saJson = $creds._SA_JSON
        if ($saJson) {
            $saPath = Join-Path $INSTALL_DIR "service-account.json"
            Write-Utf8NoBom $saPath $saJson
            Write-OK "service-account.json written"
        }

        # MERGE into .env: update the baked keys but KEEP everything already there
        # (dashboard tokens, tunnel url, etc.), so re-running the installer never
        # drops unrelated config.
        $envPath    = Join-Path $INSTALL_DIR ".env"
        $credProps  = $creds.PSObject.Properties | Where-Object { $_.Name -notlike '_*' }
        $dbVars     = [ordered]@{}
        foreach ($prop in $credProps) { $dbVars[$prop.Name] = $prop.Value }

        $envMap = [ordered]@{}
        if (Test-Path $envPath) {
            foreach ($line in [System.IO.File]::ReadAllLines($envPath)) {
                $eq = $line.IndexOf('=')
                if ($eq -gt 0 -and -not $line.TrimStart().StartsWith('#')) {
                    $envMap[$line.Substring(0, $eq).Trim()] = $line.Substring($eq + 1)
                }
            }
        }
        if (-not $envMap.Contains('GOOGLE_SERVICE_ACCOUNT_KEY_PATH')) { $envMap['GOOGLE_SERVICE_ACCOUNT_KEY_PATH'] = './service-account.json' }
        foreach ($k in $dbVars.Keys) { $envMap[$k] = $dbVars[$k] }
        $envText = (@("# Auto-generated by Maintenance Mailer installer") + ($envMap.Keys | ForEach-Object { "$_=$($envMap[$_])" })) -join [System.Environment]::NewLine
        Write-Utf8NoBom $envPath ($envText + [System.Environment]::NewLine)
        Write-OK ".env updated with $($credProps.Count) credential(s) (other settings preserved)"

        # Save to database (data/mailer-credentials.json)
        $dataDir = Join-Path $INSTALL_DIR "data"
        if (-not (Test-Path $dataDir)) { New-Item -ItemType Directory -Path $dataDir -Force | Out-Null }
        $saParsed = $null
        if ($saJson) {
            try { $saParsed = $saJson | ConvertFrom-Json } catch {}
        }
        $dbPayload = @{
            updatedAt = (Get-Date -Format "o")
            description = "OfficeOS Mailer & Integration Credentials Database"
            vars = $dbVars
            serviceAccount = $saParsed
        }
        $jsonPayload = $dbPayload | ConvertTo-Json -Depth 10
        Write-Utf8NoBom (Join-Path $dataDir "mailer-credentials.json") $jsonPayload
        Write-OK "Database credentials written (data/mailer-credentials.json)"

        # Write setup-complete flag so wizard is skipped
        Write-Utf8NoBom (Join-Path $dataDir ".setup-complete") (Get-Date -Format "o")
        Write-OK "Setup wizard skipped (credentials already configured)"
    } catch {
        Write-Warn "Could not inject credentials: $_"
        Write-Warn "The setup wizard will open in your browser instead."
    }
}

# -- Step 6: Desktop shortcut ---------------------------------
Write-Step "Checking desktop shortcut..."
try {
    $batContent = "@echo off`r`ncd /d `"%~dp0`"`r`nstart /b cmd /c `"timeout /t 2 >nul ^&^& start http://localhost:3000`"`r`nnode src/server.js`r`npause"
    $batPath    = Join-Path $INSTALL_DIR "START-HERE.bat"
    if (-not (Test-Path $batPath)) { $batContent | Set-Content -Path $batPath -Encoding ASCII }

    $shortcutPath = "$env:USERPROFILE\Desktop\Maintenance Mailer.lnk"
    if (-not (Test-Path $shortcutPath)) {
        $wsh = New-Object -ComObject WScript.Shell
        $sc  = $wsh.CreateShortcut($shortcutPath)
        $sc.TargetPath       = $batPath
        $sc.WorkingDirectory = $INSTALL_DIR
        $sc.Description      = "Launch Maintenance Mailer"
        $sc.IconLocation     = "shell32.dll,12"
        $sc.Save()
        Write-OK "Desktop shortcut created"
    } else {
        Write-OK "Desktop shortcut already exists"
    }
} catch { Write-Warn "Could not create shortcut (non-critical): $_" }

# -- Step 7: Launch -------------------------------------------
Write-Host ""
Write-Host "  ========================================================" -ForegroundColor Green
Write-Host "      SETUP COMPLETE - LAUNCHING NOW                      " -ForegroundColor Green
Write-Host "  ========================================================" -ForegroundColor Green
Write-Host ""

# Check if server is already running on port 3000
$serverRunning = $false
try {
    $tcp = New-Object System.Net.Sockets.TcpClient
    $async = $tcp.BeginConnect("127.0.0.1", 3000, $null, $null)
    $ok = $async.AsyncWaitHandle.WaitOne(800, $false)
    if ($ok -and $tcp.Connected) {
        $tcp.EndConnect($async)
        $serverRunning = $true
    }
    $tcp.Close()
} catch {}

# Restart if already running, so freshly-updated code is actually loaded (the
# installer previously SKIPPED launch when a server was up, leaving OLD code).
if ($serverRunning) {
    Write-Step "Restarting the running server so the new code loads..."
    try {
        $conns = Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue
        foreach ($c in $conns) {
            $proc = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue
            if ($proc -and $proc.ProcessName -eq 'node') { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue; Write-OK "Stopped node PID $($proc.Id)" }
        }
    } catch {}
    Get-Process cloudflared -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
    $serverRunning = $false
}

if (-not $serverRunning) {
    Write-Step "Launching local server..."
    $batPath = Join-Path $INSTALL_DIR "START-HERE.bat"
    Start-Process -FilePath "cmd.exe" -ArgumentList "/c `"$batPath`"" -WorkingDirectory $INSTALL_DIR
    # Wait up to 10 seconds for server to be responsive
    for ($i = 0; $i -lt 20; $i++) {
        Start-Sleep -Milliseconds 500
        try {
            $tcp = New-Object System.Net.Sockets.TcpClient
            $async = $tcp.BeginConnect("127.0.0.1", 3000, $null, $null)
            if ($async.AsyncWaitHandle.WaitOne(400, $false) -and $tcp.Connected) {
                $tcp.EndConnect($async)
                $tcp.Close()
                $serverRunning = $true
                break
            }
            $tcp.Close()
        } catch {}
    }
}

if ($serverRunning) {
    Write-OK "Server is live on http://localhost:3000"
}

# Auto-start and retrieve Cloudflare Quick Tunnel link
Write-Step "Generating Cloudflare Quick Tunnel link..."
$tunnelUrl = $null
for ($t = 0; $t -lt 3; $t++) {
    try {
        $res = Invoke-RestMethod -Uri "http://localhost:3000/api/tunnel/start" -Method Post -TimeoutSec 35 -ErrorAction SilentlyContinue
        if ($res.ok -and $res.url) {
            $tunnelUrl = $res.url
            break
        }
    } catch {
        Start-Sleep -Seconds 1
    }
}

if ($tunnelUrl) {
    Write-Host ""
    Write-Host "  ========================================================" -ForegroundColor Green
    Write-Host "     CLOUD TUNNEL URL (QUICK PUBLIC URL):                 " -ForegroundColor Green
    Write-Host "     $tunnelUrl" -ForegroundColor Yellow
    Write-Host "  ========================================================" -ForegroundColor Green
    Write-Host ""
    try {
        Set-Clipboard -Value $tunnelUrl
        Write-OK "URL copied to clipboard! (Ready to paste in Quick Public URL)"
    } catch {}
    try { Clear-DnsClientCache -ErrorAction SilentlyContinue } catch {}
    Write-OK "Automatically synced with Cloudflare dashboard!"
    Write-Host "    Cloud Dashboard: https://officeos-dashboard.taion16240.workers.dev" -ForegroundColor Cyan
} else {
    Write-Warn "Tunnel taking a moment to initialize. You can also start or view it in the dashboard."
}

Write-Host ""
Write-Host "  Opening dashboard in your browser..." -ForegroundColor Green
Start-Process "http://localhost:3000"
Write-Host ""
Write-Host "  All done! Everything is up to date." -ForegroundColor Cyan
