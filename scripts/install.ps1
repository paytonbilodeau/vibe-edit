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
  node    = "winget install --id OpenJS.NodeJS.LTS -e"
  npm     = "winget install --id OpenJS.NodeJS.LTS -e"
  python  = "winget install --id Python.Python.3.12 -e"
  ffmpeg  = "winget install --id Gyan.FFmpeg -e"
  ffprobe = "winget install --id Gyan.FFmpeg -e"
}

if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
  $Fixes.node = $Fixes.npm = "Start-Process https://nodejs.org/en/download  # Choose the LTS Windows installer (.msi)"
}

function Stop-Install([string]$Message, [string]$Tool) {
  Write-Host ""
  Write-Host $Message
  Write-Host "Fix:"
  Write-Host "  $($Fixes[$Tool])"
  Write-Host "Then open a new terminal and run this script again."
  exit 1
}

# Windows PowerShell does not stop when Git, npm or Node fails, so check each one.
function Assert-Exit([string]$Message) {
  if ($LASTEXITCODE -ne 0) { throw $Message }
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
if ($LASTEXITCODE -ne 0) {
  Stop-Install "FFmpeg is installed but does not run." "ffmpeg"
}
$missing = @("ass", "subtitles", "drawtext") | Where-Object { $filters -notmatch "(?m)^\s*[A-Z.|]+\s+$_\s+" }
if ($missing) {
  Write-Warning "This FFmpeg has no $($missing -join ', ') filter, so captions and titles cannot render with it. Nothing to do now. The next step, vibe-edit setup, offers a full FFmpeg build and uses it for every job."
}

if (Test-Path (Join-Path $InstallDir ".git")) {
  Write-Host "Updating Vibe Edit in $InstallDir..."
  git -C $InstallDir fetch --quiet origin $Ref
  Assert-Exit "Could not fetch $Ref. Check your connection and try again."
  git -C $InstallDir checkout --quiet $Ref
  Assert-Exit "Could not switch to $Ref. Check the files in $InstallDir."
  git -C $InstallDir pull --ff-only --quiet origin $Ref
  Assert-Exit "Could not update $Ref. Check the Git message above."
} else {
  Write-Host "Cloning Vibe Edit into $InstallDir..."
  git clone --quiet --depth 1 --branch $Ref $RepoUrl $InstallDir
  Assert-Exit "Could not download Vibe Edit. Check the Git message above."
}

# The version this source should build. The installed command must report it.
$Expected = (Get-Content -Raw -LiteralPath (Join-Path $InstallDir "package.json") | ConvertFrom-Json).version
if (-not $Expected) { throw "Could not read the version in $InstallDir\package.json." }

Push-Location $InstallDir
try {
  Write-Host "Installing dependencies and building Vibe Edit..."
  npm.cmd install --no-audit --no-fund
  Assert-Exit "Could not install dependencies. Check the npm message above."
  # A build that fails can leave an older build in place. Only files written from here on count.
  $BuildStart = (Get-Date).AddSeconds(-2)
  npm.cmd run build
  Assert-Exit "Build failed. Check the build message above."
} finally {
  Pop-Location
}

$Cli = Join-Path $InstallDir "packages\server\dist\cli.js"
if (-not (Test-Path -LiteralPath $Cli -PathType Leaf) -or (Get-Item -LiteralPath $Cli).LastWriteTime -lt $BuildStart) {
  Write-Host "The build did not produce a new $Cli. Run 'npm run build' in $InstallDir to see the error."
  exit 1
}

# Check the new build runs and is the version just downloaded before anything points to it.
$Built = (node $Cli --version | Out-String).Trim()
Assert-Exit "The new build does not start. Run 'node $Cli --version' to see the error."
if ($Built -ne $Expected) {
  throw "The build reports version $Built, but the source is $Expected. Run 'npm run build' in $InstallDir, then run this script again."
}

# The launcher finds Node each time it starts, so AI apps keep working after Node updates.
$LauncherJson = node $Cli launcher --json | Out-String
Assert-Exit "Vibe Edit could not write the launcher. Check that your user folder is writable."
$Launcher = ($LauncherJson | ConvertFrom-Json).path
if (-not $Launcher -or -not (Test-Path -LiteralPath $Launcher -PathType Leaf)) {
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
