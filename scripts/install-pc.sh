#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_BIN="$(command -v node)"
BRIDGE_JS="$REPO_ROOT/pc/pc-bridge.cjs"

if [ -z "$NODE_BIN" ]; then
  echo "Error: Node.js (>=22.13) is required." >&2
  exit 1
fi

OS_NAME="$(uname -s)"
if [ "$OS_NAME" = "Darwin" ]; then
  PLIST="$HOME/Library/LaunchAgents/com.antigravity.pad.bridge.plist"
  mkdir -p "$HOME/Library/LaunchAgents"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.antigravity.pad.bridge</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>$BRIDGE_JS</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/tmp/antigravity-pad-bridge.log</string>
  <key>StandardErrorPath</key><string>/tmp/antigravity-pad-bridge.log</string>
</dict>
</plist>
EOF
  launchctl unload "$PLIST" >/dev/null 2>&1 || true
  launchctl load -w "$PLIST"
  echo "Installed macOS LaunchAgent: $PLIST"
elif [ "$OS_NAME" = "Linux" ]; then
  UNIT_DIR="$HOME/.config/systemd/user"
  UNIT_FILE="$UNIT_DIR/antigravity-pad-bridge.service"
  mkdir -p "$UNIT_DIR"
  cat > "$UNIT_FILE" <<EOF
[Unit]
Description=AntigravityPad PC Bridge and Bidirectional Sync
After=network-online.target

[Service]
ExecStart=$NODE_BIN $BRIDGE_JS
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable --now antigravity-pad-bridge.service
  echo "Installed systemd user service: $UNIT_FILE"
else
  echo "Unsupported OS for install-pc.sh: $OS_NAME (use scripts/install-pc.ps1 on Windows)" >&2
  exit 1
fi

sleep 1
exec "$NODE_BIN" "$BRIDGE_JS" --pair
