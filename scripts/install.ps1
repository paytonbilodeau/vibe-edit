# Run as a standard user. No permanent execution policy, PATH, or profile changes.
[CmdletBinding()]
param([string]$Client = "cli", [switch]$Basic)
$ErrorActionPreference = "Stop"
$RELEASE = "v4.0.0"
$ARCHIVE_SHA256 = "805e7d01330e734437f82342dd43bd5bd61d3e7621f6bf7db18e3d57d75798f1"
$Root = if ($env:VIBE_EDIT_DIR) { $env:VIBE_EDIT_DIR } else { Join-Path $env:LOCALAPPDATA "Vibe Edit Agent" }
if (![IO.Path]::IsPathRooted($Root)) { throw "Choose an absolute VIBE_EDIT_DIR." }
$Root = [IO.Path]::GetFullPath($Root)
function Assert-LocalFolder([string]$Path) {
  if ((Test-Path -LiteralPath $Path) -and ((Get-Item -LiteralPath $Path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw "Unexpected link in the install folder."
  }
}
function Check-Archive([string]$File, [string]$Hash) {
  if ((Get-FileHash -Algorithm SHA256 -LiteralPath $File).Hash -ne $Hash) {
    throw "Checksum mismatch. No code from this archive was run. Download the installer and archive again."
  }
}
function Check-Node([string]$Exe) {
  if (!$Exe -or !(Test-Path -LiteralPath $Exe -PathType Leaf)) { return $false }
  & $Exe -e 'const [a,b]=process.versions.node.split(/\./).map(Number);process.exit(a>22||a===22&&b>=6?0:1)'
  return $LASTEXITCODE -eq 0
}
Assert-LocalFolder $Root
$Stage = Join-Path $Root (".install." + [guid]::NewGuid().ToString('N'))
$Runtime = Join-Path $Stage "runtime"
[IO.Directory]::CreateDirectory($Runtime) | Out-Null
$old = @{}
try {
  $Bundle = Join-Path $Stage "runtime.tar.gz"
  if ($env:VIBE_EDIT_ARCHIVE) {
    Copy-Item -LiteralPath $env:VIBE_EDIT_ARCHIVE -Destination $Bundle
  } else {
    Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/paytonbilodeau/vibe-edit/releases/download/$RELEASE/vibe-edit-runtime.tar.gz" -OutFile $Bundle
  }
  Check-Archive $Bundle $ARCHIVE_SHA256
  & tar.exe -xzf $Bundle -C $Runtime
  if ($LASTEXITCODE -ne 0) { throw "The bundle could not be extracted. Retry with the Windows tar utility installed." }
  foreach ($name in @("NODE_OPTIONS","NODE_PATH","PYTHONHOME","PYTHONPATH","VIRTUAL_ENV","VIBE_EDIT_REPO","VIBE_EDIT_URL")) {
    $old[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
    [Environment]::SetEnvironmentVariable($name, $null, "Process")
  }
  $Node = (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
  if (!(Check-Node $Node)) {
    $arch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "arm64" } else { "x64" }
    $hash = if ($arch -eq "arm64") { "e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f" } else { "97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc" }
    $Name = "node-v24.24.0-win-$arch"
    $NodeDir = Join-Path $Root $Name
    Assert-LocalFolder $NodeDir
    $Node = Join-Path $NodeDir "node.exe"
    if (!(Test-Path -LiteralPath $NodeDir)) {
      $Zip = Join-Path $Stage "node.zip"
      Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/v24.24.0/$Name.zip" -OutFile $Zip
      Check-Archive $Zip $hash
      Expand-Archive -LiteralPath $Zip -DestinationPath $Stage
      [IO.Directory]::Move((Join-Path $Stage $Name), $NodeDir)
    }
    if (!(Check-Node $Node)) { throw "Install Node.js 22.6 or later and retry." }
  }
  $Options = @("--client", $Client)
  if ($Basic) { $Options += "--basic" }
  & $Node (Join-Path $Runtime "scripts\bootstrap.mjs") $Root $ARCHIVE_SHA256 $RELEASE @Options
  if ($LASTEXITCODE -ne 0) { throw "Vibe Edit setup needs attention. See the specific fix above." }
} finally {
  foreach ($name in $old.Keys) { [Environment]::SetEnvironmentVariable($name, $old[$name], "Process") }
  if (Test-Path -LiteralPath $Stage) { Remove-Item -LiteralPath $Stage -Recurse -Force }
}
