$ErrorActionPreference = "Stop"

$RepoUrl = "https://github.com/paytonbilodeau/vibe-edit.git"
$InstallDir = if ($env:VIBE_EDIT_DIR) { $env:VIBE_EDIT_DIR } else { Join-Path $env:LOCALAPPDATA "vibe-edit" }
$BinDir = Join-Path $env:LOCALAPPDATA "vibe-edit\bin"

foreach ($tool in @("git", "node", "npm", "python")) {
  if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
    Write-Error "Missing required tool: $tool. Install it first, then re-run."
  }
}

$nodeMajor = [int](node -p 'process.versions.node.split(".")[0]')
if ($nodeMajor -lt 20) {
  Write-Error "Vibe Edit requires Node.js 20 or newer."
}

if (-not (Get-Command "ffmpeg" -ErrorAction SilentlyContinue)) {
  Write-Warning "ffmpeg was not found on PATH. Install it (e.g. 'winget install Gyan.FFmpeg') before rendering."
}

if (Test-Path (Join-Path $InstallDir ".git")) {
  Write-Host "Updating Vibe Edit in $InstallDir..."
  git -C $InstallDir pull --ff-only origin main
} else {
  Write-Host "Cloning Vibe Edit into $InstallDir..."
  git clone --depth 1 $RepoUrl $InstallDir
}

Push-Location $InstallDir
try {
  Write-Host "Installing dependencies and building Vibe Edit..."
  npm install --no-audit --no-fund
  npm run build
} finally {
  Pop-Location
}

New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
$cmdWrapper = "@echo off`r`nnode `"$InstallDir\packages\server\dist\cli.js`" %*`r`n"
Set-Content -Path (Join-Path $BinDir "vibe-edit.cmd") -Value $cmdWrapper -Encoding ASCII

$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if (-not ($userPath -split ";" | Where-Object { $_ -eq $BinDir })) {
  [Environment]::SetEnvironmentVariable("Path", "$userPath;$BinDir", "User")
  Write-Host "Added $BinDir to your user PATH. Open a new terminal to use 'vibe-edit'."
}

Write-Host ""
Write-Host "Vibe Edit is installed. Run 'vibe-edit' to start Studio."
