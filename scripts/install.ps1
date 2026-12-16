# Install Vibe Edit for this user: clone, build, write the launcher AI apps run, and add `vibe-edit` to PATH.
# Every tool it asks for is free. Overrides: VIBE_EDIT_DIR, VIBE_EDIT_REPO_URL, VIBE_EDIT_REF.
$ErrorActionPreference = "Stop"

$RepoUrl = if ($env:VIBE_EDIT_REPO_URL) { $env:VIBE_EDIT_REPO_URL } else { "https://github.com/paytonbilodeau/vibe-edit.git" }
$Ref = if ($env:VIBE_EDIT_REF) { $env:VIBE_EDIT_REF } else { "main" }
$InstallDir = if ($env:VIBE_EDIT_DIR) { $env:VIBE_EDIT_DIR } else { Join-Path $env:LOCALAPPDATA "vibe-edit" }
$BinDir = if ($env:VIBE_EDIT_BIN_DIR) { $env:VIBE_EDIT_BIN_DIR } else { Join-Path $env:LOCALAPPDATA "vibe-edit\bin" }

# The one command that installs a missing tool on Windows.
$Fixes = @{
  git     = "winget install --id Git.Git -e"
  node    = "Install Node.js 22 LTS with the Windows installer from https://nodejs.org/dist/latest-v22.x/"
  npm     = "Install Node.js 22 LTS with the Windows installer from https://nodejs.org/dist/latest-v22.x/"
  python  = "winget install --id Python.Python.3.12 -e"
  ffmpeg  = "winget install --id Gyan.FFmpeg -e"
  ffprobe = "winget install --id Gyan.FFmpeg -e"
}

function Stop-Install([string]$Message, [string]$Tool) {
  Write-Host ""
  Write-Host $Message
  Write-Host "Fix:"
  Write-Host "  $($Fixes[$Tool])"
  Write-Host "Then open a new terminal and run this script again."
  exit 1
}

foreach ($tool in @("git", "node", "npm", "python")) {
  if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
    Stop-Install "Vibe Edit needs $tool, and it is not installed." $tool
  }
}

$nodeVersion = node -p process.versions.node
if ($LASTEXITCODE -ne 0 -or [version]$nodeVersion -lt [version]"22.6.0") {
  Stop-Install "Vibe Edit needs Node.js 22.6 or newer (found $nodeVersion)." "node"
}

$hasFfmpeg = [bool](Get-Command "ffmpeg" -ErrorAction SilentlyContinue)
$hasFfprobe = [bool](Get-Command "ffprobe" -ErrorAction SilentlyContinue)
if (-not $hasFfmpeg -and -not $hasFfprobe) {
  Stop-Install "Vibe Edit needs FFmpeg and ffprobe, and neither is installed." "ffmpeg"
} elseif (-not $hasFfmpeg) {
  Stop-Install "Vibe Edit needs FFmpeg. ffprobe is installed but ffmpeg is not." "ffmpeg"
} elseif (-not $hasFfprobe) {
  Stop-Install "Vibe Edit needs ffprobe, which comes with FFmpeg. ffmpeg is installed but ffprobe is not." "ffprobe"
}
$filters = (ffmpeg -hide_banner -filters 2>$null) -join "`n"
$missing = @("ass", "subtitles", "drawtext") | Where-Object { $filters -notmatch "(?m)^\s*[A-Z.|]+\s+$_\s+" }
if ($missing) {
  Write-Warning "This FFmpeg has no $($missing -join ', ') filter, so captions and titles will not render. Install a full build: $($Fixes['ffmpeg'])"
}

if (Test-Path (Join-Path $InstallDir ".git")) {
  Write-Host "Updating Vibe Edit in $InstallDir..."
  git -C $InstallDir fetch --quiet origin $Ref
  if ($LASTEXITCODE -ne 0) { throw "Could not fetch $Ref. Check your connection and try again." }
  git -C $InstallDir checkout --quiet $Ref
  if ($LASTEXITCODE -ne 0) { throw "Could not switch to $Ref. Check the files in $InstallDir." }
  git -C $InstallDir pull --ff-only --quiet origin $Ref
} else {
  Write-Host "Cloning Vibe Edit into $InstallDir..."
  git clone --quiet --depth 1 --branch $Ref $RepoUrl $InstallDir
}

if ($LASTEXITCODE -ne 0) { throw "Could not install the source. Check the Git message above." }

Push-Location $InstallDir
try {
  Write-Host "Installing dependencies and building Vibe Edit..."
  npm.cmd install --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { throw "Could not install dependencies. Check the npm message above." }
  npm.cmd run build
  if ($LASTEXITCODE -ne 0) { throw "Build failed. Check the build message above." }
} finally {
  Pop-Location
}

$Cli = Join-Path $InstallDir "packages\server\dist\cli.js"
if (-not (Test-Path $Cli)) {
  Write-Host "The build did not produce $Cli. Run 'npm run build' in $InstallDir to see the error."
  exit 1
}

# The launcher finds Node each time it starts, so AI apps keep working after Node updates.
$Launcher = (node $Cli launcher --json | Out-String | ConvertFrom-Json).path
if ($LASTEXITCODE -ne 0 -or -not $Launcher -or -not (Test-Path -LiteralPath $Launcher -PathType Leaf)) {
  throw "Vibe Edit could not write the launcher. Check that your user folder is writable."
}

New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
$cmdWrapper = @(
  "@echo off",
  "rem Vibe Edit command. Runs the launcher, which finds Node and starts Vibe Edit.",
  "if not exist `"$Launcher`" goto direct",
  "call `"$Launcher`" %*",
  "exit /b %errorlevel%",
  ":direct",
  "node `"$Cli`" %*"
) -join "`r`n"
Set-Content -Path (Join-Path $BinDir "vibe-edit.cmd") -Value ($cmdWrapper + "`r`n") -Encoding ASCII

$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if (-not $env:VIBE_EDIT_BIN_DIR -and -not ($userPath -split ";" | Where-Object { $_ -eq $BinDir })) {
  [Environment]::SetEnvironmentVariable("Path", "$userPath;$BinDir", "User")
  Write-Host "Added $BinDir to your user PATH. Open a new terminal to use 'vibe-edit'."
}

Write-Host ""
Write-Host "Vibe Edit is installed."
Write-Host "Launcher for AI apps: $Launcher"
Write-Host ""
Write-Host "Next: vibe-edit setup"
Write-Host "It shows what it will do first: install the free core (a full FFmpeg, a managed Python, the speech model),"
Write-Host "connect the AI apps it finds, add the core skills, and run a first cut on the sample."
