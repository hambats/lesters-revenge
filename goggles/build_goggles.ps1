$ErrorActionPreference = 'Stop'
$ndkRoot = if ($env:ANDROID_NDK_HOME) { $env:ANDROID_NDK_HOME } else { Get-ChildItem "$env:LOCALAPPDATA\Android\Sdk\ndk" -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending | Select-Object -First 1 -ExpandProperty FullName }
if (-not $ndkRoot) { throw "Set ANDROID_NDK_HOME or install Android NDK under %LOCALAPPDATA%\Android\Sdk\ndk." }
$ndkBin = Join-Path $ndkRoot 'toolchains\llvm\prebuilt\windows-x86_64\bin'
$cc = Join-Path $ndkBin 'aarch64-linux-android28-clang.cmd'
$readelf = Join-Path $ndkBin 'llvm-readelf.exe'

$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent (Split-Path -Parent $dir)
$g3view = Join-Path $root 'g3view'
New-Item -ItemType Directory -Force -Path "$dir\out" | Out-Null

Write-Host "[1/3] Compiling gta5_ui_hide.so & g3hook.so..."
& $cc -O2 -shared -fPIC -s -Wall -Wextra -Werror -o "$dir\out\gta5_ui_hide.so" "$dir\gta5_ui_hide.c" -ldl -pthread
if ($LASTEXITCODE -ne 0) { throw "Failed gta5_ui_hide.so" }
& $cc -O2 -shared -fPIC -s -Wall -Wextra -Werror -o "$dir\out\g3hook.so" "$dir\g3hook.c" -ldl -pthread
if ($LASTEXITCODE -ne 0) { throw "Failed g3hook.so" }

Write-Host "[2/3] Compiling g3_fpv_rx (VIC 1901 3D JPS + Plane 4 H.264)..."
& $cc -O2 -s -Wall -Wextra -Wno-unused-parameter -std=c11 -D_GNU_SOURCE `
    "-I$g3view\src" "-I$g3view\jpeg\include" `
    -o "$dir\out\g3_fpv_rx" "$dir\g3_fpv_rx.c" `
    "$g3view\jpeg\lib\libturbojpeg.a" `
    "$g3view\g3libs\libduml_hal.so" "$g3view\g3libs\libduml_fb.so" `
    -pthread -ldl -lm "-Wl,--allow-shlib-undefined"
if ($LASTEXITCODE -ne 0) { throw "Failed g3_fpv_rx" }

foreach ($s in @('start_g3_rx.sh', 'stop_g3_rx.sh')) {
    $p = Join-Path $dir $s
    $txt = [System.IO.File]::ReadAllText($p).Replace("`r`n", "`n")
    [System.IO.File]::WriteAllText((Join-Path "$dir\out" $s), $txt, (New-Object System.Text.UTF8Encoding($false)))
    [System.IO.File]::WriteAllText($p, $txt, (New-Object System.Text.UTF8Encoding($false)))
}

Write-Host "[3/3] Checking DT_NEEDED dependencies..."
& $readelf -d "$dir\out\g3_fpv_rx" | Select-String 'NEEDED'
Get-Item "$dir\out\*" | Select-Object Name, Length | Format-Table -AutoSize
