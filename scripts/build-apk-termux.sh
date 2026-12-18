#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail

export HOME="${HOME:-/data/data/com.termux/files/home}"
export PREFIX="${PREFIX:-/data/data/com.termux/files/usr}"
export TMPDIR="${TMPDIR:-$PREFIX/tmp}"
export PATH="$PREFIX/bin:/system/bin:$PATH"

REPO_ROOT="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
APP_DIR="$REPO_ROOT/android/app"
SHARE_DIR="$HOME/.local/share/antigravity-pad"
KEYSTORE="$SHARE_DIR/release.keystore"
BUILD_DIR="$TMPDIR/agy_apk_build"
OUT_APK="$SHARE_DIR/AntigravityPad.apk"

ANDROID_JAR="$(find "$PREFIX" -name "android.jar" 2>/dev/null | head -n 1 || true)"
if [ -z "$ANDROID_JAR" ]; then
  echo "ERROR: android.jar not found in $PREFIX. Install openjdk / apksigner / d8 / aapt packages in Termux." >&2
  exit 1
fi

rm -rf "$BUILD_DIR"
mkdir -p "$BUILD_DIR/res/drawable" "$BUILD_DIR/res/values" "$BUILD_DIR/res/values-zh" \
         "$BUILD_DIR/src/com/antigravity/pad" "$BUILD_DIR/gen" "$BUILD_DIR/obj" "$BUILD_DIR/build" "$SHARE_DIR"

if [ ! -f "$APP_DIR/res/drawable/ic_launcher.png" ] && [ -f "$REPO_ROOT/scripts/generate-icon.cjs" ]; then
  node "$REPO_ROOT/scripts/generate-icon.cjs" "$APP_DIR/res/drawable/ic_launcher.png"
fi

cp "$APP_DIR/res/drawable/ic_launcher.png" "$BUILD_DIR/res/drawable/ic_launcher.png"
cp "$APP_DIR/res/values/strings.xml" "$BUILD_DIR/res/values/strings.xml"
cp "$APP_DIR/res/values-zh/strings.xml" "$BUILD_DIR/res/values-zh/strings.xml"
cp "$APP_DIR/AndroidManifest.xml" "$BUILD_DIR/AndroidManifest.xml"
cp "$APP_DIR/src/com/antigravity/pad/MainActivity.java" "$BUILD_DIR/src/com/antigravity/pad/MainActivity.java"

cd "$BUILD_DIR"

echo "=== [1/5] aapt package ==="
aapt package -f -m -J gen -M AndroidManifest.xml -S res -I /system/framework/framework-res.apk -F build/unsigned.apk

echo "=== [2/5] javac ==="
javac -source 8 -target 8 -bootclasspath "$ANDROID_JAR" -cp "$ANDROID_JAR" -d obj $(find src gen -name "*.java")

echo "=== [3/5] d8 ==="
d8 --lib "$ANDROID_JAR" --min-api 26 --output build/ $(find obj -name "*.class")

echo "=== [4/5] package dex ==="
(cd build && zip -u unsigned.apk classes.dex)

echo "=== [5/5] sign APK ==="
if [ ! -f "$KEYSTORE" ]; then
  keytool -genkeypair -noprompt -keystore "$KEYSTORE" \
    -storepass antigravity -keypass antigravity -alias agy \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=AntigravityPad,O=Community,C=CN"
fi

apksigner sign --ks "$KEYSTORE" --ks-pass pass:antigravity --key-pass pass:antigravity \
  --v1-signing-enabled true --v2-signing-enabled true --v3-signing-enabled true \
  --out "$OUT_APK" build/unsigned.apk

apksigner verify --verbose "$OUT_APK"
rm -rf "$BUILD_DIR"
echo "Built APK: $OUT_APK"

# Install automatically when running with Root, otherwise prompt standard Android package installer
if [ "$(id -u)" = "0" ]; then
  pm install -r -g "$OUT_APK"
  dumpsys deviceidle whitelist +com.antigravity.pad >/dev/null 2>&1 || true
elif command -v su >/dev/null 2>&1 && su -c id 2>/dev/null | grep -q "uid=0"; then
  su -c "pm install -r -g '$OUT_APK' && dumpsys deviceidle whitelist +com.antigravity.pad"
elif command -v termux-open >/dev/null 2>&1; then
  echo "已生成 APK: $OUT_APK ，正在调起系统安装器（免 Root 模式请手动点击安装）..."
  termux-open "$OUT_APK" || true
else
  echo "免 Root 模式请手动打开文件管理器安装: $OUT_APK"
fi
