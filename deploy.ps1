#requires -Version 5
<#
.SYNOPSIS
  Деплой серверной версии RSS Reader на боевой сервер.
.DESCRIPTION
  Пакует код (БЕЗ локальной базы server/data), грузит на сервер,
  распаковывает в /opt/rss-reader, перезапускает сервис и проверяет
  здоровье. Данные пользователей (SQLite на сервере) не затрагиваются.
.EXAMPLE
  .\deploy.ps1
  .\deploy.ps1 -RemoteHost root@10.0.0.5 -Key $env:USERPROFILE\.ssh\other_key
#>
param(
  [string]$RemoteHost = 'root@104.253.134.74',
  [string]$Key = (Join-Path $env:USERPROFILE '.ssh\paris'),
  [string]$RemoteDir = '/opt/rss-reader'
)

$ErrorActionPreference = 'Stop'
$repo = $PSScriptRoot
$sshOpts = @('-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'ConnectTimeout=10', '-i', $Key)

# 0. Предупреждение о незакоммиченных изменениях (не блокирует)
if (Get-Command git -ErrorAction SilentlyContinue) {
  try {
    $dirty = & git -C $repo status --porcelain 2>$null
    if ($dirty) { Write-Warning "В репо есть незакоммиченные изменения — деплоится рабочее дерево:"; $dirty | ForEach-Object { Write-Warning "  $_" } }
  } catch { }
}

# 0b. Проверка согласованности версий: манифест (APK) vs APP_VERSION (веб).
#     При релизе бампятся оба — если разошлись, предупреждаем, чтобы веб
#     не показывал устаревшую версию рядом с заголовком.
try {
  $manifestText = Get-Content (Join-Path $repo 'android\AndroidManifest.xml') -Raw
  $mVer = [regex]::Match($manifestText, 'android:versionName="([^"]+)"').Groups[1].Value
  $jsText = [System.IO.File]::ReadAllText((Join-Path $repo 'server\public\app.js'))
  $jVer = [regex]::Match($jsText, "const APP_VERSION = '([^']+)'").Groups[1].Value
  if ($mVer -and $jVer -and $mVer -ne $jVer) {
    Write-Warning "Расхождение версий: манифест=$mVer, APP_VERSION в app.js=$jVer — подними константу в server/public/app.js и public/app.js до $mVer"
  }
} catch { }

# 1. Проверка синтаксиса перед отправкой
foreach ($f in @('server\server.js', 'server\db.js', 'feedParser.js', 'articleExtractor.js', 'ljFallback.js', 'decodeResponse.js')) {
  & node --check (Join-Path $repo $f)
  if ($LASTEXITCODE -ne 0) { throw "Синтаксическая ошибка в $f — деплой отменён" }
}
Write-Host '[1/4] синтаксис: ok'

# 2. Архив кода (локальная БД исключается)
$tar = Join-Path $env:TEMP ('rss-deploy-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.tar.gz')
& tar --exclude=server/data -czf $tar -C $repo feedParser.js articleExtractor.js ljFallback.js decodeResponse.js server
if ($LASTEXITCODE -ne 0) { throw 'Не удалось создать архив' }
Write-Host '[2/4] архив: ok'

# 3. Загрузка и распаковка на сервере
& scp @sshOpts $tar "${RemoteHost}:/tmp/rss-deploy.tar.gz"
if ($LASTEXITCODE -ne 0) { throw 'Не удалось загрузить архив' }
Write-Host '[3/4] загружено'

$remote = "mkdir -p $RemoteDir" +
  " && tar -xzf /tmp/rss-deploy.tar.gz -C $RemoteDir" +
  ' && rm /tmp/rss-deploy.tar.gz' +
  " && chown -R rss:rss $RemoteDir" +
  ' && systemctl restart rss-reader' +
  ' && sleep 2' +
  ' && systemctl is-active rss-reader' +
  " && curl -s -o /dev/null -w 'local:%{http_code}\n' http://127.0.0.1:3000/"
& ssh @sshOpts $RemoteHost $remote
if ($LASTEXITCODE -ne 0) { throw 'Деплой на сервере завершился с ошибкой' }

Remove-Item $tar -ErrorAction SilentlyContinue
Write-Host '[4/4] ДЕПЛОЙ ЗАВЕРШЁН — сервис перезапущен и отвечает'