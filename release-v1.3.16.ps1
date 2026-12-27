#requires -Version 5
<#
.SYNOPSIS
  Создаёт GitHub Release v1.3.16 и прикрепляет APK 1.3.16.
.DESCRIPTION
  Патч-релиз: ЖЖ-фиды снова загружаются в Android-приложении. LiveJournal
  блокирует IP дата-центров (сервер rss.nuacho.top) на уровне TCP, поэтому
  теперь XML ЖЖ-лент качает само устройство (домашний/мобильный IP не в бане)
  и присылает его серверу на разбор — фильтрация рекламы и parseFeed
  остаются на сервере. Серверная часть (POST /api/feed) задеплоена отдельно;
  к релизу крепится новый APK (MainActivity.java + native-shim.js + сервер).
  Токен читается из переменной окружения $env:GH_TOKEN в момент запуска и нигде
  не сохраняется. Запускать в терминале, где токен задан:
    $env:GH_TOKEN = 'github_pat_...'   (или 'ghp_...')
    powershell -File release-v1.3.16.ps1
  Скрипт идемпотентен: если релиз для тега уже есть — берёт его, если APK уже
  прикреплён — не грузит повторно.
#>
$ErrorActionPreference = 'Stop'
if (-not $env:GH_TOKEN) { throw 'Токен не задан. Сначала: $env:GH_TOKEN = "github_pat_..." (или ghp_...)' }

$Root  = $PSScriptRoot
$Apk   = Join-Path $Root 'android\build\NuachoRSS-v1.3.16.apk'
$ApkName = 'NuachoRSS-v1.3.16.apk'
$Notes = Join-Path $Root 'release-notes-v1.3.16.md'
if (-not (Test-Path $Apk))   { throw "APK не найден: $Apk - сначала соберите android\build.ps1" }
if (-not (Test-Path $Notes)) { throw "Файл заметок не найден: $Notes" }

$repo = 'nuacho/Nuacho_RSS'
$headers = @{
  Authorization        = "Bearer $($env:GH_TOKEN)"
  Accept               = 'application/vnd.github+json'
  'User-Agent'         = 'nuacho-rss-release-script'
  'X-GitHub-Api-Version' = '2022-11-28'
}

$bodyText = [System.IO.File]::ReadAllText($Notes, [System.Text.Encoding]::UTF8)
$payload = @{
  tag_name         = 'v1.3.16'
  target_commitish = 'main'
  name             = 'Nuacho RSS 1.3.16'
  body             = $bodyText
  draft            = $false
  prerelease       = $false
} | ConvertTo-Json -Depth 3

$release = $null
try {
  $release = Invoke-RestMethod -Method Post -Uri "https://api.github.com/repos/$repo/releases" `
    -Headers $headers -ContentType 'application/json; charset=utf-8' `
    -Body ([System.Text.Encoding]::UTF8.GetBytes($payload))
} catch {
  $code = $null
  if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode }
  if ($code -eq 422) {
    Write-Host 'Релиз для тега v1.3.16 уже существует — берём его'
    $release = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases/tags/v1.3.16" -Headers $headers
  } else { throw }
}
Write-Host "Релиз: $($release.html_url)"

$existing = @($release.assets) | Where-Object { $_.name -eq $ApkName }
if ($existing) {
  Write-Host "APK уже прикреплён: $($existing[0].browser_download_url)"
} else {
  $uploadUrl = "https://uploads.github.com/repos/$repo/releases/$($release.id)/assets?name=$ApkName&label=APK+(Android)"
  $apkBytes = [System.IO.File]::ReadAllBytes($Apk)
  $asset = Invoke-RestMethod -Method Post -Uri $uploadUrl `
    -Headers @{ Authorization = $headers.Authorization; 'User-Agent' = $headers.'User-Agent'; 'Content-Type' = 'application/vnd.android.package-archive' } `
    -Body $apkBytes
  Write-Host "APK загружен: $($asset.browser_download_url) ($([math]::Round($asset.size/1KB,1)) КБ)"
}