# AntigravityPad

A **cross-device bridge, bidirectional SQLite/Protobuf conversation sync engine, and native Android tablet wrapper** for Google Antigravity — supporting both **Rootless Termux mode** and **Root-enhanced mode**.

> 中文文档请查看 [README.md](./README.md)

---

## Key Capabilities

1. **Three-Mode Hot Switcher (`💻 PC` / `📱 Local` / `☁️ Cloud`)**
   - `💻 PC Mode`: Streams your desktop Antigravity UI and full host workspaces directly to your tablet with automatic `/auth/mint` credential exchange.
   - `📱 Local Mode`: Runs Google's official `android_arm64` `agy --hub` natively on the tablet when offline or away from your PC, keeping the identical Antigravity 2.0 Web UI.
   - `☁️ Cloud Mode`: Quick switch to `https://antigravity.google`.
2. **Bidirectional Incremental Conversation Sync (`Desktop ⇄ Tablet`)**
   - Preserves canonical `conversation_id` and `trajectory_id` across devices (`shared/sync-store.cjs`, built on Node's built-in `node:sqlite` + zero-dependency Protobuf wire patching).
   - Uses read-only `VACUUM INTO` snapshots + gzip compression for exports, and in-place `ATTACH DATABASE` transactions for updates.
   - Skips actively running conversations and maintains rolling backups of `conversation_summaries.db`.
   - Preserves Windows / macOS / Linux desktop workspace URI mappings in `sync-origins.json` so conversations continued on the tablet return cleanly to their original desktop projects.
3. **Firewall-Friendly Reverse TCP Pool + USB Fallback**
   - No inbound firewall exceptions needed on Windows/macOS/Linux: the PC dials outbound into an authenticated reverse TCP pool (`:4403`, HMAC-SHA256) on the tablet, with automatic USB fallback (`adb reverse tcp:14402 tcp:4402`).
4. **1-Click Pairing (QR Deep-Link & 6-Digit ECDH PIN)**
   - Built-in pure-JS QR SVG/terminal generator (`shared/qr-svg.cjs`) and local Web Pairing Portal at `http://127.0.0.1:4405`.
   - **6-digit PIN pairing** uses UDP broadcast + `prime256v1` ECDH + `AES-256-GCM` to securely exchange the 256-bit bridge secret without exposing plaintext secrets over LAN.
   - `agypad://pair?...` Android intent handling for instant camera QR pairing.
5. **Non-Root Termux & Root-Enhanced Dual Support**
   - Automatically detects `geteuid() == 0` at runtime: runs cleanly inside standard unrooted Termux (`termux-wake-lock` + `Termux:Boot`), while unlocking `/data/adb/service.d` persistence and abstract-socket CDP `:9229` forwarding on rooted tablets.

---

## Quick Start

### Prerequisites
- **PC**: [Node.js >= 22.13](https://nodejs.org/) (provides `node:sqlite` with zero external npm dependencies) and Antigravity Desktop.
- **Tablet**: Android 8.0+ with [Termux](https://f-droid.org/packages/com.termux/).

### 1. Setup on PC
- **Windows (PowerShell)**:
  ```powershell
  .\scripts\install-pc.ps1
  ```
- **macOS / Linux**:
  ```bash
  bash ./scripts/install-pc.sh
  ```
- Or run directly:
  ```bash
  npm start     # Start bridge + open pairing portal at http://127.0.0.1:4405
  npm run pair  # Print terminal QR + 6-digit pairing PIN
  ```

### 2. Setup on Tablet (Termux)
```bash
bash ./scripts/install-pad-termux.sh
```
This installs Termux dependencies, deploys `pad-pc-bridge.mjs` / `pad-sync-daemon.cjs` / `agy-launcher.py`, registers the `agypad` helper CLI, builds & signs the APK locally on-device (`android/app`), and installs it (silently via `pm install` on Root, or via Android's standard package installer on non-Root).

> **Note**: For offline **📱 Local** mode and local conversation sync, install Google's official `android_arm64` `agy` binary to `~/.local/bin/agy` and run `agy login`. Remote **💻 PC** mode works even without `agy` installed on the tablet.

### 3. Pair & Go
Open `http://127.0.0.1:4405` on your PC, then tap the floating pill in **AntigravityPad** on your tablet → **"🔗 配对电脑 / 查看连接状态"** to enter the 6-digit PIN or scan the QR code.

---

## Running Tests
```bash
npm test
```
Runs `node --test test/sync-and-pair.test.cjs`, verifying QR matrix generation, `agypad://pair` round-tripping, UDP `prime256v1` ECDH + `AES-256-GCM` PIN pairing (including wrong-PIN rejection), and full bidirectional SQLite WAL + Protobuf conversation sync.

---

## License & Compliance
MIT License — see [LICENSE](./LICENSE).
This repository distributes **only** original bridge, sync, Android wrapper, icon generation, and installer code. No proprietary Google `agy` binaries, OAuth tokens, or personal configs are included.
