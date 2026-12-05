$ErrorActionPreference = "Continue"

# Proxy for crates.io / downloads when available
$env:HTTP_PROXY  = "http://127.0.0.1:7897"
$env:HTTPS_PROXY = "http://127.0.0.1:7897"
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

$env:CARGO_TARGET_DIR = "C:\Users\Public\zayverge-target"

# Ensure sidecars & resources exist beside target\debug\ZayVerge.exe for instant Sidecar launch
$dbgDir = "$env:CARGO_TARGET_DIR\debug"
New-Item -ItemType Directory -Force -Path "$dbgDir\resources" | Out-Null
Copy-Item "D:\software\code\ZayVerge\src-tauri\sidecar\verge-mihomo-x86_64-pc-windows-msvc.exe" "$dbgDir\verge-mihomo.exe" -Force
Copy-Item "D:\software\code\ZayVerge\src-tauri\sidecar\verge-mihomo-alpha-x86_64-pc-windows-msvc.exe" "$dbgDir\verge-mihomo-alpha.exe" -Force
Copy-Item "D:\software\code\ZayVerge\src-tauri\resources\*" "$dbgDir\resources\" -Force

# Close any previous release ZayVerge instance so dev instance owns the window cleanly
Get-Process -Name "ZayVerge" -ErrorAction SilentlyContinue | Stop-Process -Force

Set-Location "D:\software\code\ZayVerge"
Write-Output "=== Starting ZayVerge Live Hot-Reload Dev Mode (Vite HMR + Tauri) ==="
& "$pnpmBin\pnpm.cmd" tauri dev --config src-tauri/tauri.windows.conf.json
