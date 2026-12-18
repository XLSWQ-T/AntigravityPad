#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail

export HOME="${HOME:-/data/data/com.termux/files/home}"
export PREFIX="${PREFIX:-/data/data/com.termux/files/usr}"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN_DIR="$HOME/.local/bin"
SHARE_DIR="$HOME/.local/share/antigravity-pad"
BOOT_DIR="$HOME/.termux/boot"

echo "=== [1/5] 安装 Termux 依赖包 ==="
pkg update -y
pkg install -y python nodejs-lts openjdk-21 aapt ecj d8 apksigner zip curl termux-api || true

mkdir -p "$BIN_DIR" "$SHARE_DIR/sync-state" "$BOOT_DIR" "$HOME/.gemini/antigravity-cli"

echo "=== [2/5] 部署共享同步引擎与平板守护脚本 ==="
cp "$REPO_ROOT/shared/sync-store.cjs" "$SHARE_DIR/sync-store.cjs"
cp "$REPO_ROOT/shared/qr-svg.cjs" "$SHARE_DIR/qr-svg.cjs"
cp "$REPO_ROOT/android/termux/agy-launcher.py" "$BIN_DIR/agy-launcher.py"
cp "$REPO_ROOT/android/termux/pad-pc-bridge.mjs" "$BIN_DIR/pad-pc-bridge.mjs"
cp "$REPO_ROOT/android/termux/pad-sync-daemon.cjs" "$BIN_DIR/pad-sync-daemon.cjs"
chmod 755 "$BIN_DIR/agy-launcher.py" "$BIN_DIR/pad-pc-bridge.mjs" "$BIN_DIR/pad-sync-daemon.cjs"

echo "=== [3/5] 安装 agypad 管理命令与开机自启 ==="
cat > "$BIN_DIR/agypad" <<'EOF'
#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
HOME="${HOME:-/data/data/com.termux/files/home}"
PREFIX="${PREFIX:-/data/data/com.termux/files/usr}"
TMPDIR="${TMPDIR:-$PREFIX/tmp}"
BIN_DIR="$HOME/.local/bin"
CMD="${1:-start}"

case "$CMD" in
  start)
    if curl -fsS --max-time 1 http://127.0.0.1:4401/healthz >/dev/null 2>&1; then
      echo "AntigravityPad 后台服务已在运行 (http://127.0.0.1:4401)"
    else
      command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock || true
      mkdir -p "$TMPDIR"
      nohup "$PREFIX/bin/python3" "$BIN_DIR/agy-launcher.py" > "$TMPDIR/agy_launcher.log" 2>&1 < /dev/null &
      sleep 2
      echo "AntigravityPad 后台服务已启动 (http://127.0.0.1:4401)"
    fi
    ;;
  stop)
    pkill -f "agy-launcher.py" || true
    pkill -f "pad-pc-bridge.mjs" || true
    pkill -f "pad-sync-daemon.cjs" || true
    pkill -f "/.local/bin/agy --hub" || true
    command -v termux-wake-unlock >/dev/null 2>&1 && termux-wake-unlock || true
    echo "AntigravityPad 后台服务已停止"
    ;;
  restart)
    "$0" stop
    sleep 1
    "$0" start
    ;;
  status)
    curl -sS http://127.0.0.1:4401/api/runtime-info || echo "未运行"
    echo ""
    ;;
  *)
    echo "用法: agypad {start|stop|restart|status}"
    exit 1
    ;;
esac
EOF
chmod 755 "$BIN_DIR/agypad"

# 免 Root 模式: Termux:Boot 开机自启 + ~/.bashrc 进终端自动拉起
cat > "$BOOT_DIR/antigravity-pad.sh" <<'EOF'
#!/data/data/com.termux/files/usr/bin/sh
/data/data/com.termux/files/home/.local/bin/agypad start
EOF
chmod 700 "$BOOT_DIR/antigravity-pad.sh"

# 可选 Root 增强自启 (KernelSU / Magisk)
if command -v su >/dev/null 2>&1 && su -c id 2>/dev/null | grep -q "uid=0"; then
  echo "检测到 Root 权限，正在配置 /data/adb/service.d/antigravity_hub.sh 开机自启..."
  su -c "mkdir -p /data/adb/service.d && cat > /data/adb/service.d/antigravity_hub.sh <<'ROOTEOF'
#!/system/bin/sh
(
  while [ \"\$(getprop sys.boot_completed)\" != \"1\" ]; do
    sleep 2
  done
  sleep 3
  if ! /system/bin/curl -fsS --max-time 1 http://127.0.0.1:4401/healthz >/dev/null 2>&1; then
    nohup /data/data/com.termux/files/usr/bin/python3 /data/data/com.termux/files/home/.local/bin/agy-launcher.py >/data/data/com.termux/files/usr/tmp/agy_launcher.log 2>&1 &
  fi
) &
ROOTEOF
chmod 755 /data/adb/service.d/antigravity_hub.sh"
fi

echo "=== [4/5] 检查官方 agy CLI (本地离线引擎所需，不随仓库打包分发) ==="
if [ ! -x "$BIN_DIR/agy" ]; then
  echo "[提示] 未检测到 ~/.local/bin/agy。"
  echo " - 仅使用「💻 远程连接电脑」模式时无需安装 agy，现在即可配合电脑端使用！"
  echo " - 如需「📱 平板本地引擎（离线运行）」与双向聊天同步，请先按 Google 官方方式安装 android_arm64 版 agy 至 ~/.local/bin/agy 并执行 agy login 登录。"
else
  echo "已检测到官方 agy CLI: $("$BIN_DIR/agy" --version 2>/dev/null || echo ok)"
fi

echo "=== [5/5] 编译并安装 Android App & 启动守护 ==="
"$BIN_DIR/agypad" restart
bash "$REPO_ROOT/scripts/build-apk-termux.sh" "$REPO_ROOT"

echo ""
echo "✅ AntigravityPad 平板端部署完成！请打开「反重力 / Antigravity」App，点击左下角胶囊 ->「🔗 配对电脑」。"
