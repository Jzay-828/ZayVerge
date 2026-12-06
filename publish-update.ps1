<#
.SYNOPSIS
  ZayVerge 一键发版与自动更新推送脚本
.EXAMPLE
  $env:GITHUB_TOKEN = "ghp_你的Token"
  .\publish-update.ps1 -Version "1.0.1" -Notes "优化界面体验，修复若干问题。"
#>
param(
  [Parameter(Mandatory = $true)]
  [ValidatePattern('^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$')]
  [string]$Version,

  [string]$Notes = "例行性能优化与稳定性修复。",

  [string]$Owner = "Jzay-828",
  [string]$Repo = "ZayVerge",
  [string]$Token = $env:GITHUB_TOKEN,
  [switch]$SkipBuild,
  [switch]$SkipGitPush
)

$ErrorActionPreference = "Stop"
if (-not $Token) {
  throw "请先设置环境变量 `$env:GITHUB_TOKEN 或通过 -Token 参数传入 GitHub Personal Access Token。"
}

$root = "D:\software\code\ZayVerge"
Set-Location $root

# 1. Sync version across package.json, src-tauri/Cargo.toml, src-tauri/tauri.conf.json, app-display-version.ts
Write-Host "=== [1/5] 同步版本号为 v$Version ===" -ForegroundColor Cyan
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

$pkgPath = Join-Path $root "package.json"
$pkgText = [System.IO.File]::ReadAllText($pkgPath, $utf8NoBom)
$pkgText = [regex]::Replace($pkgText, '("version"\s*:\s*")[^"]+(")', "`${1}$Version`${2}", 1)
[System.IO.File]::WriteAllText($pkgPath, $pkgText, $utf8NoBom)

$cargoPath = Join-Path $root "src-tauri\Cargo.toml"
$cargoText = [System.IO.File]::ReadAllText($cargoPath, $utf8NoBom)
$cargoText = [regex]::Replace($cargoText, '(?m)^version\s*=\s*"[^"]+"', "version = `"$Version`"", 1)
[System.IO.File]::WriteAllText($cargoPath, $cargoText, $utf8NoBom)

$tauriConfPath = Join-Path $root "src-tauri\tauri.conf.json"
$tauriText = [System.IO.File]::ReadAllText($tauriConfPath, $utf8NoBom)
$tauriText = [regex]::Replace($tauriText, '("version"\s*:\s*")[^"]+(")', "`${1}$Version`${2}", 1)
[System.IO.File]::WriteAllText($tauriConfPath, $tauriText, $utf8NoBom)

$verTsPath = Join-Path $root "src\utils\app-display-version.ts"
[System.IO.File]::WriteAllText($verTsPath, "export const APP_DISPLAY_VERSION = 'v$Version'`n", $utf8NoBom)

# 2. Build signed release installer & portable zip
if (-not $SkipBuild) {
  Write-Host "=== [2/5] 编译签名安装包与便携版 ===" -ForegroundColor Cyan
  & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root "build-zayverge.ps1")
  if ($LASTEXITCODE -ne 0) { throw "编译打包失败，退出码 $LASTEXITCODE" }
}

$relDir = Join-Path $root "release"
$targetDir = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { "C:\Users\Public\zayverge-target" }
$nsisDir = Join-Path $targetDir "release\bundle\nsis"
$setupName = "ZayVerge_${Version}_x64-setup.exe"
$sigName = "$setupName.sig"
$portableName = "ZayVerge_${Version}_x64-portable.zip"

$setupPath = Join-Path $relDir $setupName
$sigPath = Join-Path $nsisDir $sigName
if (-not (Test-Path $sigPath)) {
  $sigPath = Join-Path $relDir $sigName
}
$portablePath = Join-Path $relDir $portableName

if (-not (Test-Path $setupPath)) { throw "未找到安装包: $setupPath" }
if (-not (Test-Path $sigPath)) { throw "未找到签名文件: $sigName（已检查 $nsisDir 与 $relDir，请确认私钥 C:\Users\枝安忆\.zayverge-keys\zayverge.key 存在）" }

# 3. Generate Tauri v2 updater manifest latest.json
Write-Host "=== [3/5] 生成自动更新清单 latest.json ===" -ForegroundColor Cyan
$sigContent = (Get-Content $sigPath -Raw).Trim()
$tag = "v$Version"
$downloadUrl = "https://github.com/$Owner/$Repo/releases/download/$tag/$setupName"
$pubDate = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")

$latestObj = [ordered]@{
  version = $Version
  notes = $Notes
  pub_date = $pubDate
  platforms = [ordered]@{
    "windows-x86_64" = [ordered]@{
      signature = $sigContent
      url = $downloadUrl
    }
    "windows-x86_64-nsis" = [ordered]@{
      signature = $sigContent
      url = $downloadUrl
    }
  }
}
$tmpPubDir = Join-Path $env:TEMP "ZayVerge_publish_$Version"
New-Item -ItemType Directory -Force -Path $tmpPubDir | Out-Null
$latestPath = Join-Path $tmpPubDir "latest.json"
[System.IO.File]::WriteAllText($latestPath, ($latestObj | ConvertTo-Json -Depth 6), $utf8NoBom)

try {

# 4. Commit & push code + tag
if (-not $SkipGitPush) {
  Write-Host "=== [4/5] 提交代码并推送标签 $tag ===" -ForegroundColor Cyan
  $authHeader = "AUTHORIZATION: basic " + [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes("${Owner}:${Token}"))
  git add -A
  $status = git status --porcelain
  if ($status) {
    git commit --no-verify -m "chore(release): publish $tag"
  }
  git tag -f $tag
  $proxyArgs = @()
  if (Get-NetTCPConnection -LocalPort 7897 -State Listen -ErrorAction SilentlyContinue) {
    $proxyArgs = @("-c", "http.proxy=http://127.0.0.1:7897")
  }
  & git @proxyArgs -c "http.extraheader=$authHeader" push --no-verify origin main
  & git @proxyArgs -c "http.extraheader=$authHeader" push --no-verify origin $tag --force
}

# 5. Create or update GitHub Release and upload all assets
Write-Host "=== [5/5] 创建 GitHub Release $tag 并上传文件 ===" -ForegroundColor Cyan
$headers = @{
  Authorization = "Bearer $Token"
  Accept = "application/vnd.github+json"
  "User-Agent" = "ZayVerge-Publisher"
  "X-GitHub-Api-Version" = "2022-11-28"
}
$proxy = if (Get-NetTCPConnection -LocalPort 7897 -State Listen -ErrorAction SilentlyContinue) { "http://127.0.0.1:7897" } else { $null }

function Invoke-GHApi($Method, $Uri, $Body = $null) {
  $p = @{ Method = $Method; Uri = $Uri; Headers = $headers; UseBasicParsing = $true; TimeoutSec = 60 }
  if ($proxy) { $p.Proxy = $proxy }
  if ($Body) {
    $p.ContentType = "application/json; charset=utf-8"
    $p.Body = [System.Text.Encoding]::UTF8.GetBytes(($Body | ConvertTo-Json -Depth 6))
  }
  return Invoke-RestMethod @p
}

$release = $null
try {
  $release = Invoke-GHApi GET "https://api.github.com/repos/$Owner/$Repo/releases/tags/$tag"
  $release = Invoke-GHApi PATCH "https://api.github.com/repos/$Owner/$Repo/releases/$($release.id)" @{
    name = "ZayVerge $tag"
    body = $Notes
    draft = $false
    prerelease = $false
  }
} catch {
  $release = Invoke-GHApi POST "https://api.github.com/repos/$Owner/$Repo/releases" @{
    tag_name = $tag
    target_commitish = "main"
    name = "ZayVerge $tag"
    body = $Notes
    draft = $false
    prerelease = $false
  }
}

$uploadBase = ($release.upload_url -replace '\{\?name,label\}$', '')
$filesToUpload = @($setupPath, $sigPath, $latestPath)
if (Test-Path $portablePath) { $filesToUpload += $portablePath }

# Delete existing assets with same names before re-uploading
$existingAssets = Invoke-GHApi GET "https://api.github.com/repos/$Owner/$Repo/releases/$($release.id)/assets"
foreach ($file in $filesToUpload) {
  $name = Split-Path $file -Leaf
  $old = $existingAssets | Where-Object { $_.name -eq $name }
  if ($old) {
    Invoke-GHApi DELETE "https://api.github.com/repos/$Owner/$Repo/releases/assets/$($old.id)" | Out-Null
  }
  $contentType = if ($name.EndsWith(".json")) { "application/json" } elseif ($name.EndsWith(".sig")) { "text/plain" } else { "application/octet-stream" }
  $uploadUri = "${uploadBase}?name=$([uri]::EscapeDataString($name))"
  Write-Host "  Uploading $name ($([math]::Round((Get-Item $file).Length / 1MB, 2)) MB)..."
  $upParams = @{
    Method = "POST"
    Uri = $uploadUri
    Headers = $headers
    ContentType = $contentType
    InFile = $file
    UseBasicParsing = $true
    TimeoutSec = 300
  }
  if ($proxy) { $upParams.Proxy = $proxy }
  Invoke-RestMethod @upParams | Out-Null
}
} finally {
  Remove-Item $tmpPubDir -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host "=== 发布完成！Release 地址: $($release.html_url) ===" -ForegroundColor Green
Write-Host "=== 自动更新清单: https://github.com/$Owner/$Repo/releases/latest/download/latest.json ===" -ForegroundColor Green
