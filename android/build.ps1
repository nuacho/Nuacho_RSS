# Сборка APK без Gradle: aapt2 -> javac -> d8 -> jar -> zipalign -> apksigner.
# Запуск:  pwsh -File build.ps1   (или .\build.ps1)
$ErrorActionPreference = 'Stop'

$Root = $PSScriptRoot                       # .../RSS/android
$Rss  = Split-Path -Parent $Root            # .../RSS
$Build = Join-Path $Root 'build'

$Jbr = 'C:\Program Files\Android\Android Studio\jbr\bin'
$Sdk = Join-Path $env:LOCALAPPDATA 'Android\Sdk'
$Bt  = Join-Path $Sdk 'build-tools\36.1.0'
$Platform = Join-Path $Sdk 'platforms\android-36.1\android.jar'
$Keystore = Join-Path $Root 'debug.keystore'
$Pkg = 'ru.nuacho.rss'

foreach ($p in @("$Jbr\javac.exe", "$Jbr\jar.exe", "$Jbr\keytool.exe", "$Bt\aapt2.exe", "$Bt\zipalign.exe", "$Bt\lib\d8.jar", $Platform)) {
    if (-not (Test-Path $p)) { throw "Не найдено: $p" }
}

# 0. Чистка и подготовка каталогов сборки
if (Test-Path $Build) {
    try {
        Remove-Item $Build -Recurse -Force -ErrorAction Stop
    } catch {
        # сам каталог может быть занят другой программой (Total Commander, открытый
        # терминал) — тогда очищаем содержимое, этого достаточно для сборки
        Get-ChildItem $Build -Force | Remove-Item -Recurse -Force
        Write-Warning 'Каталог сборки занят другой программой — собираю без удаления каталога'
    }
}
$assets  = Join-Path $Build 'assets'
$classes = Join-Path $Build 'classes'
$dex     = Join-Path $Build 'dex'
New-Item -ItemType Directory -Path $assets, $classes, $dex -Force | Out-Null

# 1. Assets: серверный фронтенд (server/public — APK работает клиентом rss.nuacho.top)
#    + парсеры из корня проекта + shim моста к нативному API
Copy-Item (Join-Path $Rss 'server\public\*') $assets -Recurse -Force
Copy-Item (Join-Path $Rss 'feedParser.js') $assets -Force
Copy-Item (Join-Path $Rss 'articleExtractor.js') $assets -Force
Copy-Item (Join-Path $Root 'native-shim.js') $assets -Force

# 1b. Подключаем shim ДО app.js: он перехватывает fetch('/api/*') и выводит через
#     AndroidBridge на нативный HTTP-клиент (в браузере без моста — pass-through)
$index = Join-Path $assets 'index.html'
$html = [System.IO.File]::ReadAllText($index)
$marker = '<script src="/app.js"></script>'
if (-not $html.Contains($marker)) { throw 'В server/public/index.html не нашёл <script src="/app.js">' }
$html = $html.Replace($marker, '<script src="/native-shim.js"></script>' + "`n  " + $marker)
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($index, $html, $utf8NoBom)

# 1c. Версия в APK берётся из AndroidManifest.xml: подставляем её в APP_VERSION
#     скопированного app.js, чтобы APK никогда не показывал устаревшую версию
$manifest = Get-Content (Join-Path $Root 'AndroidManifest.xml') -Raw
$verM = [regex]::Match($manifest, 'android:versionName="([^"]+)"')
if (-not $verM.Success) { throw 'versionName не найден в AndroidManifest.xml' }
$appJs = Join-Path $assets 'app.js'
$js = [System.IO.File]::ReadAllText($appJs)
$verJs = [regex]::Match($js, "const APP_VERSION = '[^']+'")
if (-not $verJs.Success) { throw 'const APP_VERSION не найден в server/public/app.js' }
$js = $js.Replace($verJs.Value, "const APP_VERSION = '$($verM.Groups[1].Value)'")
[System.IO.File]::WriteAllText($appJs, $js, $utf8NoBom)

# 2. Ресурсы: compile + link (APK с манифестом, ресурсами и assets)
$res = Join-Path $Root 'res'
$compiledRes = Join-Path $Build 'res.zip'
& "$Bt\aapt2.exe" compile --dir $res -o $compiledRes
if ($LASTEXITCODE -ne 0) { throw 'aapt2 compile failed' }

$unsigned = Join-Path $Build "$Pkg-unsigned.apk"
& "$Bt\aapt2.exe" link -o $unsigned -I $Platform `
    --manifest (Join-Path $Root 'AndroidManifest.xml') `
    -A $assets `
    --auto-add-overlay `
    $compiledRes
if ($LASTEXITCODE -ne 0) { throw 'aapt2 link failed' }

# 2b. aapt2 на Windows пишет вложенные assets с '\' (assets/images\demo-1.svg),
#     а AssetManager Android понимает только '/'. Переименовываем записи в APK.
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::Open($unsigned, [System.IO.Compression.ZipArchiveMode]::Update)
try {
    foreach ($e in @($zip.Entries)) {
        if ($e.FullName.Contains('\')) {
            $src = $e.Open()
            $dst = $zip.CreateEntry($e.FullName.Replace('\', '/')).Open()
            $src.CopyTo($dst); $dst.Dispose(); $src.Dispose()
            $e.Delete()
        }
    }
} finally {
    $zip.Dispose()
}

# 3. Java -> class-файлы
$srcFiles = Get-ChildItem (Join-Path $Root 'src') -Recurse -Filter *.java | ForEach-Object { $_.FullName }
& "$Jbr\javac.exe" -source 8 -target 8 -Xlint:-options -bootclasspath $Platform -d $classes $srcFiles
if ($LASTEXITCODE -ne 0) { throw 'javac failed' }

# 4. class -> classes.dex (d8)
$classFiles = Get-ChildItem $classes -Recurse -Filter *.class | ForEach-Object { $_.FullName }
& "$Jbr\java.exe" -cp "$Bt\lib\d8.jar" com.android.tools.r8.D8 `
    --release --min-api 26 --lib $Platform --output $dex $classFiles
if ($LASTEXITCODE -ne 0) { throw 'd8 failed' }

# 5. classes.dex внутрь APK
& "$Jbr\jar.exe" uf $unsigned -C $dex classes.dex
if ($LASTEXITCODE -ne 0) { throw 'jar failed' }

# 6. Выравнивание
$aligned = Join-Path $Build "$Pkg-aligned.apk"
& "$Bt\zipalign.exe" -f 4 $unsigned $aligned
if ($LASTEXITCODE -ne 0) { throw 'zipalign failed' }

# 7. Keystore (создаём один раз) + подпись
if (-not (Test-Path $Keystore)) {
    & "$Jbr\keytool.exe" -genkeypair -v -keystore $Keystore `
        -storepass android -keypass android -alias androiddebugkey `
        -keyalg RSA -keysize 2048 -validity 10000 `
        -dname 'CN=Android Debug,O=Android,C=US'
    if ($LASTEXITCODE -ne 0) { throw 'keytool failed' }
}

$env:JAVA_HOME = 'C:\Program Files\Android\Android Studio\jbr'
$env:PATH = "$Jbr;$env:PATH"
# Имя APK с номером версии из манифеста: NuachoRSS-v1.1.apk
$manifest = Get-Content (Join-Path $Root 'AndroidManifest.xml') -Raw
$verM = [regex]::Match($manifest, 'android:versionName="([^"]+)"')
if (-not $verM.Success) { throw 'versionName не найден в AndroidManifest.xml' }
$final = Join-Path $Build "NuachoRSS-v$($verM.Groups[1].Value).apk"
& "$Bt\apksigner.bat" sign --ks $Keystore --ks-pass pass:android --ks-key-alias androiddebugkey `
    --key-pass pass:android --out $final $aligned
if ($LASTEXITCODE -ne 0) { throw 'apksigner sign failed' }

& "$Bt\apksigner.bat" verify $final
if ($LASTEXITCODE -ne 0) { throw 'apksigner verify failed' }

$size = [math]::Round((Get-Item $final).Length / 1KB, 1)
Write-Host "Готово: $final ($size КБ)" -ForegroundColor Green