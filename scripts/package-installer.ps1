param(
  [string]$Version
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
$desktopPackage = Join-Path $repoRoot "apps/bridge-desktop/package.json"
$installerScript = Join-Path $repoRoot "apps/bridge-desktop/installer/ss-switch.iss"
$unpackedExe = Join-Path $repoRoot "release/win-unpacked/ss switch.exe"

if (-not $Version) {
  $Version = (Get-Content $desktopPackage -Raw | ConvertFrom-Json).version
}
if ($Version -notmatch '^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$') {
  throw "Version must be in x.y.z format: $Version"
}
if (-not (Test-Path $unpackedExe)) {
  throw "Missing $unpackedExe. Run pnpm package:win first."
}

$compiler = Get-Command ISCC.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1
if (-not $compiler) {
  $candidates = @(
    $(if (${env:ProgramFiles(x86)}) { Join-Path ${env:ProgramFiles(x86)} "Inno Setup 6/ISCC.exe" }),
    $(if ($env:ProgramFiles) { Join-Path $env:ProgramFiles "Inno Setup 6/ISCC.exe" }),
    $(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA "Programs/Inno Setup 6/ISCC.exe" }),
    "D:\Program Files (x86)\Inno Setup 6\ISCC.exe",
    "D:\Program Files\Inno Setup 6\ISCC.exe"
  ) | Where-Object { $_ }
  foreach ($candidate in $candidates) {
    if (Test-Path $candidate) {
      $compiler = $candidate
      break
    }
  }
}
if (-not $compiler) {
  throw "Inno Setup 6 (ISCC.exe) is required to build the installer."
}

& $compiler "/DAppVersion=$Version" $installerScript
if ($LASTEXITCODE -ne 0) {
  throw "Inno Setup failed with exit code $LASTEXITCODE."
}
