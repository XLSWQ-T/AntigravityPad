param(
    [string]$AdbPath = "",
    [string]$Serial = ""
)

$ErrorActionPreference = 'Stop'

function Resolve-Adb {
    if ($AdbPath -and (Test-Path $AdbPath)) { return $AdbPath }
    $cmd = Get-Command adb -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $fallback = Join-Path $env:USERPROFILE "Downloads\lib\adb.exe"
    if (Test-Path $fallback) { return $fallback }
    throw "未找到 adb.exe，请传入 -AdbPath 或将 platform-tools 加入 PATH。"
}

$Adb = Resolve-Adb
$RepoRoot = Split-Path -Parent $PSScriptRoot

$DevOut = & $Adb devices
$Lines = $DevOut | Select-String -Pattern "^\S+\s+device$"
if (-not $Lines) {
    throw "未检测到已连接的 ADB 设备，请连接平板并开启 USB 调试后重试。"
}
if (-not $Serial) {
    $Serial = ($Lines[0].Line -split "\s+")[0]
}
Write-Host "目标设备: $Serial (adb: $Adb)"

$Stage = "/data/local/tmp/agypad_upgrade"
& $Adb -s $Serial shell "rm -rf $Stage && mkdir -p $Stage/shared $Stage/termux $Stage/app/res/drawable $Stage/app/res/values $Stage/app/res/values-zh $Stage/app/src/com/antigravity/pad" | Out-Null

# Ensure original icon exists locally before pushing
& node (Join-Path $RepoRoot "scripts\generate-icon.cjs") | Out-Null

$Pairs = @(
    @((Join-Path $RepoRoot "shared\sync-store.cjs"), "$Stage/shared/sync-store.cjs"),
    @((Join-Path $RepoRoot "shared\qr-svg.cjs"), "$Stage/shared/qr-svg.cjs"),
    @((Join-Path $RepoRoot "android\termux\agy-launcher.py"), "$Stage/termux/agy-launcher.py"),
    @((Join-Path $RepoRoot "android\termux\pad-pc-bridge.mjs"), "$Stage/termux/pad-pc-bridge.mjs"),
    @((Join-Path $RepoRoot "android\termux\pad-sync-daemon.cjs"), "$Stage/termux/pad-sync-daemon.cjs"),
    @((Join-Path $RepoRoot "android\app\AndroidManifest.xml"), "$Stage/app/AndroidManifest.xml"),
    @((Join-Path $RepoRoot "android\app\res\drawable\ic_launcher.png"), "$Stage/app/res/drawable/ic_launcher.png"),
    @((Join-Path $RepoRoot "android\app\res\values\strings.xml"), "$Stage/app/res/values/strings.xml"),
    @((Join-Path $RepoRoot "android\app\res\values-zh\strings.xml"), "$Stage/app/res/values-zh/strings.xml"),
    @((Join-Path $RepoRoot "android\app\src\com\antigravity\pad\MainActivity.java"), "$Stage/app/src/com/antigravity/pad/MainActivity.java"),
    @((Join-Path $RepoRoot "scripts\build-apk-termux.sh"), "$Stage/build-apk-termux.sh")
)

foreach ($pair in $Pairs) {
    & $Adb -s $Serial push $pair[0] $pair[1] | Out-Null
}

$RemoteScript = @'
#!/system/bin/sh
set -eu
STAGE="/data/local/tmp/agypad_upgrade"
HOME_DIR="/data/data/com.termux/files/home"
PREFIX="/data/data/com.termux/files/usr"
TMP_DIR="$PREFIX/tmp"
SHARE_DIR="$HOME_DIR/.local/share/antigravity-pad"
BIN_DIR="$HOME_DIR/.local/bin"

UGID="$(stat -c '%u:%g' "$HOME_DIR")"
UID_ONLY="$(stat -c '%u' "$HOME_DIR")"
GID_ONLY="$(stat -c '%g' "$HOME_DIR")"

mkdir -p "$SHARE_DIR/sync-state" "$BIN_DIR" "$TMP_DIR"

for f in \
  "$STAGE/shared/sync-store.cjs:$SHARE_DIR/sync-store.cjs" \
  "$STAGE/shared/qr-svg.cjs:$SHARE_DIR/qr-svg.cjs" \
  "$STAGE/termux/agy-launcher.py:$BIN_DIR/agy-launcher.py" \
  "$STAGE/termux/pad-pc-bridge.mjs:$BIN_DIR/pad-pc-bridge.mjs" \
  "$STAGE/termux/pad-sync-daemon.cjs:$BIN_DIR/pad-sync-daemon.cjs"; do
  SRC="${f%%:*}"
  DST="${f##*:}"
  tr -d '\r' < "$SRC" > "$DST"
  chmod 755 "$DST"
done

tr -d '\r' < "$STAGE/build-apk-termux.sh" > "$STAGE/build_run.sh"
chmod 755 "$STAGE/build_run.sh"

chown -R "$UGID" "$SHARE_DIR" "$BIN_DIR" "$TMP_DIR"

pkill -f "agy-launcher.py" || true
pkill -f "pad-pc-bridge.mjs" || true
pkill -f "pad-sync-daemon.cjs" || true
sleep 1

nohup "$PREFIX/bin/python3" "$BIN_DIR/agy-launcher.py" > "$TMP_DIR/agy_launcher.log" 2>&1 < /dev/null &
sleep 2

mkdir -p "$STAGE/apk_repo/android"
rm -rf "$STAGE/apk_repo/android/app"
cp -r "$STAGE/app" "$STAGE/apk_repo/android/app"
chown -R "$UGID" "$STAGE/apk_repo" "$STAGE/build_run.sh"

su "$UID_ONLY" -g "$GID_ONLY" -G 3003 -c "$PREFIX/bin/bash '$STAGE/build_run.sh' '$STAGE/apk_repo'"
pm install -r -g "$SHARE_DIR/AntigravityPad.apk"
dumpsys deviceidle whitelist +com.antigravity.pad >/dev/null 2>&1 || true

rm -rf "$STAGE" "$SHARE_DIR/AntigravityPad.apk"
echo "=== DONE ==="
dumpsys package com.antigravity.pad | grep versionCode
'@

$LocalRun = Join-Path $env:TEMP "agypad_remote_upgrade.sh"
$LfScript = $RemoteScript -replace "`r`n", "`n"
[System.IO.File]::WriteAllText($LocalRun, $LfScript, (New-Object System.Text.UTF8Encoding($false)))
& $Adb -s $Serial push $LocalRun "$Stage/upgrade.sh" | Out-Null
Remove-Item $LocalRun -Force -ErrorAction SilentlyContinue

& $Adb -s $Serial shell "su -c 'sh $Stage/upgrade.sh'"
& $Adb -s $Serial reverse tcp:14402 tcp:4402 | Out-Null
Write-Host "✅ 平板已升级至最新版守护进程与 APK，原有配对密钥与签名证书已完整保留！"
