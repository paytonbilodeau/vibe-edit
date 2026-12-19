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
  $Fixes.git = "Start-Process https://git-scm.com/downloads/win"
  $Fixes.python = "Start-Process https://www.python.org/downloads/windows/"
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

python -c "import sys; sys.exit(sys.version_info < (3, 10))"
if ($LASTEXITCODE -ne 0) { Stop-Install "Vibe Edit needs Python 3.10 or newer." "python" }

$hasFfmpeg = [bool](Get-Command "ffmpeg" -ErrorAction SilentlyContinue)
$hasFfprobe = [bool](Get-Command "ffprobe" -ErrorAction SilentlyContinue)
if (-not $hasFfmpeg -and -not $hasFfprobe) {
  Stop-Install "Vibe Edit needs FFmpeg and ffprobe, and neither is installed." "ffmpeg"
} elseif (-not $hasFfmpeg) {
  Stop-Install "Vibe Edit needs FFmpeg. ffprobe is installed but ffmpeg is not." "ffmpeg"
} elseif (-not $hasFfprobe) {
  Stop-Install "Vibe Edit needs ffprobe, which comes with FFmpeg. ffmpeg is installed but ffprobe is not." "ffprobe"
}
ffprobe -version *> $null
if ($LASTEXITCODE -ne 0) { Stop-Install "FFprobe is installed but does not run." "ffprobe" }
$filters = (ffmpeg -hide_banner -filters 2>$null) -join "`n"
if ($LASTEXITCODE -ne 0) {
  Stop-Install "FFmpeg is installed but does not run." "ffmpeg"
}
$missing = @("ass", "subtitles", "drawtext") | Where-Object { $filters -notmatch "(?m)^\s*[A-Z.|]+\s+$_\s+" }
if ($missing) {
  Write-Warning "This FFmpeg has no $($missing -join ', ') filter, so captions and titles cannot render with it. Nothing to do now. The next step, vibe-edit setup, offers a full FFmpeg build and uses it for every job."
}

# Each revision has its own folder. Windows npm workspaces use junctions, so build in the
# final location and switch the launcher only after this exact revision has passed its checks.
$Remote = git ls-remote --exit-code --refs $RepoUrl "refs/heads/$Ref" "refs/tags/$Ref"
Assert-Exit "Could not find $Ref. Check the repository and your connection."
$Revision = (@($Remote)[0] -split "\s+")[0]
if ($Revision -notmatch '^[0-9a-f]{40,64}$') { throw "Git did not return a revision for $Ref." }
$Builds = Join-Path $InstallDir "builds"
$Release = Join-Path $Builds $Revision
$Cli = Join-Path $Release "packages\server\dist\cli.js"
$NewBuild = -not (Test-Path -LiteralPath $Release)
$Created = $false
$Verified = $false
try {
  if ($NewBuild) {
    New-Item -ItemType Directory -Force -Path $Builds | Out-Null
    New-Item -ItemType Directory -Path $Release | Out-Null
    $Created = $true
    git clone --quiet --depth 1 --branch $Ref -- $RepoUrl $Release
    Assert-Exit "Could not download Vibe Edit. Check the Git message above."
    $Downloaded = git -C $Release rev-parse --verify $Ref
    Assert-Exit "Could not check the downloaded revision."
    if ($Downloaded -ne $Revision) { throw "The source changed during setup. Run the installer again." }
  }
  $Expected = (Get-Content -Raw -LiteralPath (Join-Path $Release "package.json") | ConvertFrom-Json).version
  if (-not $Expected) { throw "Could not read the version in $Release\package.json." }
  if ($NewBuild) {
    Push-Location -LiteralPath $Release
    try {
      Write-Host "Installing dependencies and building Vibe Edit..."
      npm.cmd install --no-audit --no-fund
      Assert-Exit "Could not install dependencies. Check the npm message above."
      $BuildStart = (Get-Date).AddSeconds(-2)
      npm.cmd run build
      Assert-Exit "Build failed. Check the build message above."
    } finally {
      Pop-Location
    }
    if (-not (Test-Path -LiteralPath $Cli -PathType Leaf) -or (Get-Item -LiteralPath $Cli).LastWriteTime -lt $BuildStart) {
      throw "The build did not produce a new $Cli. Check the build output."
    }
  } else {
    Write-Host "Checking the existing build of Vibe Edit $Expected..."
  }
  $Built = (node $Cli --version | Out-String).Trim()
  Assert-Exit "The build does not start. Run 'node $Cli --version' to see the error."
  if ($Built -ne $Expected) { throw "The build reports $Built instead of $Expected. Check $Release." }
  $Verified = $true
} finally {
  if ($Created -and -not $Verified) {
    # Node removes junctions without following them into another folder.
    node -e "require('fs').rmSync(process.argv[1], {recursive:true, force:true, maxRetries:3})" $Release
    Assert-Exit "Could not clean up the unfinished build in $Release."
  }
}

New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
$CommandPath = Join-Path $BinDir "vibe-edit.cmd"
if (Test-Path -LiteralPath $CommandPath -PathType Container) { throw "Choose another VIBE_EDIT_BIN_DIR. $CommandPath is a folder." }
$Preview = node $Cli launcher --dry-run --json | Out-String
Assert-Exit "Could not locate the launcher."
$Launcher = ($Preview | ConvertFrom-Json).path
if (-not $Launcher) { throw "Vibe Edit did not return a launcher path." }
$Nonce = [guid]::NewGuid().ToString("N")
$Pending = Join-Path $BinDir ".vibe-edit.cmd.$Nonce"
$cmdWrapper = @(
  "@echo off",
  "rem Vibe Edit command. Runs the launcher, which finds Node and starts Vibe Edit.",
  "if not exist `"$Launcher`" goto direct",
  "call `"$Launcher`" %*",
  "exit /b %errorlevel%",
  ":direct",
  "node `"$Cli`" %*"
) -join "`r`n"
try {
  Set-Content -LiteralPath (Join-Path $BinDir ".vibe-edit.cmd.$Nonce") -Value ($cmdWrapper + "`r`n") -Encoding ASCII
  $LauncherJson = node $Cli launcher --json | Out-String
  Assert-Exit "Vibe Edit could not write the launcher. Check that your user folder is writable."
  if (($LauncherJson | ConvertFrom-Json).path -ne $Launcher -or -not (Test-Path -LiteralPath $Launcher -PathType Leaf)) {
    throw "Vibe Edit could not verify the launcher."
  }
  if ([IO.Path]::GetFullPath($CommandPath) -ne [IO.Path]::GetFullPath($Launcher) -and
      (-not (Test-Path -LiteralPath $CommandPath) -or
       (Get-FileHash -LiteralPath $Pending).Hash -ne (Get-FileHash -LiteralPath $CommandPath).Hash)) {
    node -e "require('fs').renameSync(process.argv[1], process.argv[2])" $Pending $CommandPath
    Assert-Exit "Could not update $CommandPath. Close any open copy and try again."
  }
} finally {
  if (Test-Path -LiteralPath $Pending) { Remove-Item -LiteralPath $Pending -Force }
}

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
