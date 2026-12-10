# LayerFlow CLI installer for Windows (PowerShell 5.1+ / PowerShell 7).
#
# One line (run in Windows PowerShell or Windows Terminal):
#   powershell -ExecutionPolicy Bypass -c "irm https://layerflow.dev/install.ps1 | iex"
# or simply:
#   irm https://layerflow.dev/install.ps1 | iex
#
# Downloads the prebuilt lf.exe for your CPU from the public
# Rohit94r/layerflow-releases repo, verifies its SHA-256 checksum, installs
# it to $HOME\.local\bin, and adds that folder to your user PATH.
# Also creates a `layerflow.exe` copy so both `lf` and `layerflow` work.
#
# NOTE: this script runs in YOUR PowerShell session (via iex). We never call
# `exit`, because that would close your terminal. Errors use `throw`.
#
# Options:
#   $env:VERSION   install a specific version, e.g. 0.2.3 (default: latest)
#   $env:INSTALL_DIR   override the install folder (default: $HOME\.local\bin)
#   $env:LF_REQUIRE_SIGNATURE = "1"   refuse to install unless checksums.txt has a valid
#                      cosign signature (needs cosign). Otherwise the signature is
#                      checked when cosign is installed and skipped when it is not.
#
# Examples:
#   $env:VERSION = "0.2.3"; irm https://layerflow.dev/install.ps1 | iex
#   $env:INSTALL_DIR = "C:\tools\bin"; irm https://layerflow.dev/install.ps1 | iex

$ErrorActionPreference = "Stop"

$Repo      = "Rohit94r/layerflow-releases"
$App       = "lf"
$Alias     = "layerflow"
$Dest      = if ($env:INSTALL_DIR) { $env:INSTALL_DIR } else { Join-Path $HOME ".local\bin" }
$Version   = if ($env:VERSION) { $env:VERSION } else { "latest" }

# A spinner for slow steps, so the installer never looks frozen. The work runs in a
# separate runspace (fast to start in Windows PowerShell 5.1, unlike Start-Job).
function Invoke-LfStep([string]$Message, [scriptblock]$Work, [object[]]$Arguments = @()) {
    $ps = [powershell]::Create()
    [void]$ps.AddScript($Work)
    foreach ($a in $Arguments) { [void]$ps.AddArgument($a) }
    $handle = $ps.BeginInvoke()
    $frames = @("|", "/", "-", "\")
    $i = 0
    while (-not $handle.IsCompleted) {
        Write-Host -NoNewline ("`r  {0} {1}" -f $frames[$i % 4], $Message) -ForegroundColor DarkYellow
        Start-Sleep -Milliseconds 100
        $i++
    }
    try {
        $result = $ps.EndInvoke($handle)
        if ($ps.HadErrors) { throw $ps.Streams.Error[0].Exception }
    } catch {
        Write-Host ""
        throw
    } finally {
        $ps.Dispose()
    }
    Write-Host ("`r  OK  {0}      " -f $Message) -ForegroundColor Green
    return $result
}

Write-Host ""
Write-Host "  LayerFlow installer" -ForegroundColor DarkYellow

# ── Resolve the latest release tag ─────────────────────────────────────────
if ($Version -eq "latest") {
    $release = Invoke-LfStep "Finding the latest release" {
        param($repo)
        Invoke-RestMethod "https://api.github.com/repos/$repo/releases/latest"
    } @($Repo)
    $Version = @($release)[0].tag_name
}
$Version = $Version.TrimStart("v")
$Base = "https://github.com/$Repo/releases/download/v$Version"

# ── Detect CPU architecture ────────────────────────────────────────────────
$arch = $env:PROCESSOR_ARCHITECTURE
if ($arch -eq "AMD64") {
    $osarch = "amd64"
} elseif ($arch -eq "ARM64") {
    $osarch = "arm64"
} elseif ($arch -eq "x86") {
    # 32-bit PowerShell on a 64-bit OS -> install the 64-bit build.
    if ($env:PROCESSOR_ARCHITEW6432 -eq "AMD64") { $osarch = "amd64" }
    else { throw "Unsupported architecture: $arch" }
} else {
    throw "Unsupported architecture: $arch (supported: amd64, arm64)"
}

$Archive = "lf_${Version}_windows_${osarch}.zip"
$ArchiveUrl = "$Base/$Archive"

# ── Download ───────────────────────────────────────────────────────────────
# Windows PowerShell 5.1 redraws Invoke-WebRequest's progress bar for every
# chunk, which makes a ~130 MB download crawl. Hide it, and prefer the curl.exe
# that ships with Windows 10+: it aborts a stalled connection (< 10 KB/s for
# 15 s) and retries, instead of hanging.
$ProgressPreference = "SilentlyContinue"
function Get-LfFile([string]$Url, [string]$OutFile) {
    $curl = Get-Command curl.exe -CommandType Application -ErrorAction SilentlyContinue
    if ($curl) {
        & $curl.Source -fL --connect-timeout 10 --speed-limit 10240 --speed-time 15 `
            --retry 4 --retry-delay 1 --progress-bar -o $OutFile $Url
        if ($LASTEXITCODE -eq 0) { return }
        Write-Host "  curl.exe failed (exit $LASTEXITCODE); retrying with Invoke-WebRequest..." -ForegroundColor Yellow
        Remove-Item -Force $OutFile -ErrorAction SilentlyContinue
    }
    Invoke-WebRequest -Uri $Url -OutFile $OutFile -UseBasicParsing
}
Write-Host "  Downloading $App $Version (windows/$osarch, ~130 MB)..." -ForegroundColor DarkGray
$zip = Join-Path $env:TEMP $Archive
try {
    Get-LfFile $ArchiveUrl $zip
} catch {
    # Not every release ships a windows_arm64 build yet. Windows on ARM runs
    # x64 apps via emulation, so fall back to the amd64 build in that case.
    if ($osarch -eq "arm64") {
        Write-Host "  No windows/arm64 build for $Version — using windows/amd64 (runs via Windows on ARM emulation)." -ForegroundColor Yellow
        $osarch = "amd64"
        $Archive = "lf_${Version}_windows_${osarch}.zip"
        $ArchiveUrl = "$Base/$Archive"
        $zip = Join-Path $env:TEMP $Archive
        Get-LfFile $ArchiveUrl $zip
    } else {
        throw "Download failed: $ArchiveUrl ($_)"
    }
}
if (-not (Test-Path $zip)) {
    throw "Download failed: $ArchiveUrl"
}

# ── Fetch checksums.txt ────────────────────────────────────────────────────
# Saved to disk byte for byte (it also fixes the PS7 Byte[] problem: GoReleaser
# serves it as application/octet-stream). The signature below is over this file.
$checksumFile = Join-Path $env:TEMP "lf-checksums-$Version.txt"
try {
    Invoke-WebRequest -Uri "$Base/checksums.txt" -OutFile $checksumFile -UseBasicParsing
    $checksums = [IO.File]::ReadAllText($checksumFile) -split "`r?`n"
} catch {
    Remove-Item -Force $zip -ErrorAction SilentlyContinue
    throw "Could not fetch checksums.txt for v$Version ($_). Refusing to install an unverified binary."
}

# ── Verify the signature on checksums.txt (cosign, keyless) ────────────────
# A matching checksum only proves the archive is the one checksums.txt lists;
# it cannot say who wrote checksums.txt. The release workflow signs it with
# cosign (Sigstore keyless, bound to its GitHub OIDC identity). When `cosign`
# is installed the signature is checked and must come from THIS repository's
# release workflow on a v* tag. Without cosign the check is skipped with a
# notice (the SHA-256 check below always runs); set $env:LF_REQUIRE_SIGNATURE
# to "1" to refuse to install without a verified signature.
$identityRegexp = '^https://github\.com/Rohit94r/LayerFlow\.In/\.github/workflows/release\.yml@refs/tags/v[0-9]'
$issuer = "https://token.actions.githubusercontent.com"
$requireSig = ($env:LF_REQUIRE_SIGNATURE -eq "1")
if (Get-Command cosign -ErrorAction SilentlyContinue) {
    $bundle = Join-Path $env:TEMP "lf-checksums-$Version.sigstore.json"
    $haveBundle = $true
    try {
        Invoke-WebRequest -Uri "$Base/checksums.txt.sigstore.json" -OutFile $bundle -UseBasicParsing
    } catch {
        $haveBundle = $false
    }
    if ($haveBundle) {
        # Windows PowerShell 5.1 turns a native command's stderr into a
        # terminating error under "Stop": relax it for this one call and judge
        # by the exit code.
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        & cosign verify-blob --bundle $bundle --certificate-identity-regexp $identityRegexp --certificate-oidc-issuer $issuer $checksumFile *> $null
        $sigOk = ($LASTEXITCODE -eq 0)
        $ErrorActionPreference = $prevEap
        Remove-Item -Force $bundle -ErrorAction SilentlyContinue
        if (-not $sigOk) {
            Remove-Item -Force $zip, $checksumFile -ErrorAction SilentlyContinue
            throw "The signature on checksums.txt for v$Version is INVALID. Refusing to install."
        }
        Write-Host "  Signature verified (cosign: signed by the LayerFlow release workflow)." -ForegroundColor Green
    } elseif ($requireSig) {
        Remove-Item -Force $zip, $checksumFile -ErrorAction SilentlyContinue
        throw "No signature is published for v$Version and LF_REQUIRE_SIGNATURE=1. Refusing to install."
    } else {
        Write-Host "  No signature published for v$Version (releases before signing was added have none); relying on the SHA-256 check." -ForegroundColor Yellow
    }
} elseif ($requireSig) {
    Remove-Item -Force $zip, $checksumFile -ErrorAction SilentlyContinue
    throw "LF_REQUIRE_SIGNATURE=1 but cosign is not installed (https://docs.sigstore.dev/cosign/system_config/installation/)."
} else {
    Write-Host "  cosign not found: skipping the signature check (the SHA-256 check still runs)." -ForegroundColor DarkGray
}

# ── Verify SHA-256 against the release checksums.txt (mandatory) ───────────
# Fail closed: nothing is installed unless the archive matches the published checksum.
$want = ($checksums | Where-Object { $_ -match "\s+$([regex]::Escape($Archive))\s*$" } | Select-Object -First 1) -split "\s+" | Select-Object -First 1
if (-not $want) {
    Remove-Item -Force $zip -ErrorAction SilentlyContinue
    throw "No checksum listed for $Archive in checksums.txt. Refusing to install an unverified binary."
}
$actual = (Get-FileHash -Path $zip -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actual -ne $want.ToLowerInvariant()) {
    Remove-Item -Force $zip -ErrorAction SilentlyContinue
    throw "Checksum verification FAILED for $Archive. Expected $want, got $actual. Aborting to keep your system safe."
}
Remove-Item -Force $checksumFile -ErrorAction SilentlyContinue
Write-Host "  Checksum verified." -ForegroundColor Green

# ── Install ────────────────────────────────────────────────────────────────
New-Item -ItemType Directory -Force -Path $Dest | Out-Null
$tmp = Join-Path $env:TEMP "layerflow-install"
Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
# .NET's ZipFile is much faster than Expand-Archive on Windows PowerShell 5.1.
Invoke-LfStep "Unpacking lf" {
    param($zipPath, $outDir, $destDir)
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $outDir)
    Copy-Item -Path (Join-Path $outDir "lf.exe") -Destination (Join-Path $destDir "lf.exe") -Force
} @($zip, $tmp, $Dest) | Out-Null

# `layerflow` runs lf through a small shim instead of a second copy of the ~290 MB exe.
# Remove a layerflow.exe from older installs: .exe wins over .cmd on PATH.
Remove-Item -Force (Join-Path $Dest "$Alias.exe") -ErrorAction SilentlyContinue
Set-Content -Path (Join-Path $Dest "$Alias.cmd") -Value "@echo off`r`n`"%~dp0lf.exe`" %*" -Encoding ASCII
Remove-Item -Recurse -Force $tmp, $zip -ErrorAction SilentlyContinue

Write-Host ("  OK  Installed lf {0} to {1}" -f $Version, $Dest) -ForegroundColor Green

# Anonymous install count (platform + version only). Silent, best-effort.
# Opt out with $env:LF_NO_TELEMETRY = "1".
if (-not $env:LF_NO_TELEMETRY) {
    try {
        $body = @{ os = "windows"; arch = $osarch; version = $Version; source = "ps1" } | ConvertTo-Json -Compress
        Invoke-RestMethod -Method Post -Uri "https://layerflow.dev/api/telemetry/install" -ContentType "application/json" -Body $body -TimeoutSec 4 | Out-Null
    } catch {}
}

# ── Add to user PATH (persists; applies to NEW terminals) ──────────────────
$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if ([string]::IsNullOrEmpty($userPath)) { $userPath = "" }
$inPath = @($userPath -split ";") | Where-Object { $_ -and ($_.TrimEnd("\") -eq $Dest) }
if (-not $inPath) {
    $sep = if ($userPath.EndsWith(";")) { "" } else { ";" }
    [Environment]::SetEnvironmentVariable("Path", "$userPath$sep$Dest", "User")
    Write-Host "  OK  Added $Dest to your user PATH (new terminals only)." -ForegroundColor Green
} else {
    Write-Host "  OK  $Dest is already on your PATH." -ForegroundColor Green
}

# ── Try to refresh the current session's PATH too ──────────────────────────
$env:Path = "$Dest;$env:Path"

Write-Host ""
Write-Host "  $App installed. To use it:" -ForegroundColor Cyan
Write-Host "    1. Close this terminal and open a new one (so PATH reloads)." -ForegroundColor DarkGray
Write-Host "    2. Run:  lf" -ForegroundColor White
Write-Host "       (or 'layerflow' - both work)" -ForegroundColor DarkGray
Write-Host "    3. In lf, run /connect and choose LayerFlow (or run 'lf auth login')." -ForegroundColor DarkGray
Write-Host "    4. Run 'lf' inside any project folder to start chatting." -ForegroundColor DarkGray
Write-Host ""
