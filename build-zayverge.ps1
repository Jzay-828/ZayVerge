$ErrorActionPreference = "Continue"

# Proxy for fast crates.io / GitHub downloads when local proxy 7897 is listening
if (Get-NetTCPConnection -LocalPort 7897 -State Listen -ErrorAction SilentlyContinue) {
  $env:HTTP_PROXY  = "http://127.0.0.1:7897"
  $env:HTTPS_PROXY = "http://127.0.0.1:7897"
} else {
  Remove-Item Env:HTTP_PROXY -ErrorAction SilentlyContinue
  Remove-Item Env:HTTPS_PROXY -ErrorAction SilentlyContinue
}
$env:CARGO_HTTP_MULTIPLEXING = "false"

# Load portable MSVC + Windows 11 SDK
$msvcEnv = Get-Content "C:\Users\Public\msvc-portable\env.json" | ConvertFrom-Json
$vcRoot = "C:\Users\Public\msvc-portable\Contents\VC\Tools\MSVC\$($msvcEnv.msvcVer)\"
$sdkRoot = "C:\Users\Public\msvc-portable\SDK\Windows Kits\10\"

$env:VCToolsInstallDir = $vcRoot
$env:WindowsSdkDir = $sdkRoot
$env:WindowsSDKVersion = "$($msvcEnv.sdkVer)\"
$env:INCLUDE = "$($msvcEnv.vcInc);$($msvcEnv.sdkIncUcrt);$($msvcEnv.sdkIncUm);$($msvcEnv.sdkIncShared);$($msvcEnv.sdkIncWinrt)"
$env:LIB = "$($msvcEnv.vcLib);$($msvcEnv.sdkLibUcrt);$($msvcEnv.sdkLibUm)"
$env:CC = "$($msvcEnv.vcBin)\cl.exe"
$env:CXX = "$($msvcEnv.vcBin)\cl.exe"
$env:AR = "$($msvcEnv.vcBin)\lib.exe"

$pnpmBin = "$env:LOCALAPPDATA\pnpm-bin\node_modules\.bin"
$cargoBin = "$env:USERPROFILE\.cargo\bin"
$env:PATH = "$($msvcEnv.vcBin);$($msvcEnv.sdkBin);$cargoBin;$pnpmBin;D:\software\nodejs;D:\software\Git\cmd;$env:PATH"

# Put Cargo build intermediate cache on C: so D: stays clean & fast
$env:CARGO_TARGET_DIR = "C:\Users\Public\zayverge-target"

# Load ZayVerge Tauri Updater Ed25519 signing private key (stored outside repo)
$keyFile = Join-Path $env:USERPROFILE ".zayverge-keys\zayverge.key"
if (-not $env:TAURI_SIGNING_PRIVATE_KEY -and (Test-Path $keyFile)) {
  $env:TAURI_SIGNING_PRIVATE_KEY = (Get-Content $keyFile -Raw).Trim()
  if (-not $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD) {
    $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = ""
  }
  Write-Output "=== Updater signing key loaded from $keyFile ==="
}

Set-Location "D:\software\code\ZayVerge"
$pkgText = [System.IO.File]::ReadAllText("D:\software\code\ZayVerge\package.json", [System.Text.Encoding]::UTF8)
$ver = ([regex]::Match($pkgText, '"version"\s*:\s*"([^"]+)"')).Groups[1].Value

Write-Output "=== Toolchain Check (ZayVerge v$ver) ==="
& rustc --version
& cargo --version

# Clear stale NSIS artifacts so only current version gets copied
$nsisDir = "$env:CARGO_TARGET_DIR\release\bundle\nsis"
if (Test-Path $nsisDir) {
  Get-ChildItem (Join-Path $nsisDir "*") -Include "*.exe","*.sig" -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
}

Write-Output "=== Building ZayVerge v$ver Release + Signed NSIS Installer ==="
& "$pnpmBin\pnpm.cmd" tauri build --bundles nsis --config src-tauri/tauri.windows.conf.json
$exitCode = $LASTEXITCODE
Write-Output "=== Tauri build exit code: $exitCode ==="
if ($exitCode -ne 0) { exit $exitCode }

# Assemble standalone runnable folder + signed NSIS installer + portable ZIP at D:\software\code\ZayVerge\release\
$relOut = "D:\software\code\ZayVerge\release"
New-Item -ItemType Directory -Force -Path "$relOut\resources" | Out-Null

# Try updating standalone release exe (skip gracefully if currently running)
try { Copy-Item "$env:CARGO_TARGET_DIR\release\ZayVerge.exe" "$relOut\ZayVerge.exe" -Force -ErrorAction Stop } catch { Write-Warning "release\ZayVerge.exe is running; built binary is at $env:CARGO_TARGET_DIR\release\ZayVerge.exe" }
try { Copy-Item "D:\software\code\ZayVerge\src-tauri\sidecar\verge-mihomo-x86_64-pc-windows-msvc.exe" "$relOut\verge-mihomo.exe" -Force -ErrorAction Stop } catch {}
try { Copy-Item "D:\software\code\ZayVerge\src-tauri\sidecar\verge-mihomo-x86_64-pc-windows-msvc.exe" "$relOut\zayverge-mihomo.exe" -Force -ErrorAction Stop } catch {}
try { Copy-Item "D:\software\code\ZayVerge\src-tauri\sidecar\verge-mihomo-alpha-x86_64-pc-windows-msvc.exe" "$relOut\verge-mihomo-alpha.exe" -Force -ErrorAction Stop } catch {}
Copy-Item "D:\software\code\ZayVerge\src-tauri\resources\*" "$relOut\resources\" -Force

# Copy signed NSIS setup exe & .sig
Get-ChildItem (Join-Path $relOut "*") -Include "ZayVerge_*_x64-setup.exe","ZayVerge_*_x64-setup.exe.sig","ZayVerge_*_x64-portable.zip" -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
if (Test-Path $nsisDir) {
  Get-ChildItem (Join-Path $nsisDir "*") -Include "*.exe","*.sig" -File | ForEach-Object {
    Copy-Item $_.FullName (Join-Path $relOut $_.Name) -Force
  }
}

# Build clean portable ZIP from the freshly compiled target binary (always works even if release\ZayVerge.exe is running!)
$stageDir = Join-Path $env:TEMP "ZayVerge_portable_stage_$ver"
Remove-Item $stageDir -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path "$stageDir\resources" | Out-Null
Copy-Item "$env:CARGO_TARGET_DIR\release\ZayVerge.exe" "$stageDir\ZayVerge.exe" -Force
Copy-Item "D:\software\code\ZayVerge\src-tauri\sidecar\verge-mihomo-x86_64-pc-windows-msvc.exe" "$stageDir\verge-mihomo.exe" -Force
Copy-Item "D:\software\code\ZayVerge\src-tauri\sidecar\verge-mihomo-alpha-x86_64-pc-windows-msvc.exe" "$stageDir\verge-mihomo-alpha.exe" -Force
Copy-Item "D:\software\code\ZayVerge\src-tauri\resources\*" "$stageDir\resources\" -Force

$portableZip = Join-Path $relOut "ZayVerge_${ver}_x64-portable.zip"
Compress-Archive -Path "$stageDir\*" -DestinationPath $portableZip -CompressionLevel Optimal -Force
Remove-Item $stageDir -Recurse -Force -ErrorAction SilentlyContinue

Write-Output "=== Final ZayVerge v$ver Release Artifacts ==="
Get-ChildItem $relOut | Select-Object Name, Length, LastWriteTime | Format-Table -AutoSize
