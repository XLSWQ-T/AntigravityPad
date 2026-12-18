# AntigravityPad

让 **Android 平板** 拥有近乎 1:1 桌面级交互体验的 **Google Antigravity 跨端桥接、双向聊天记录同步与原生客户端套件**（支持 **免 Root Termux 模式** 与 **Root 增强模式**）。

---

## 核心特性

1. **三模合一热切（原生悬浮胶囊 `⇄`）**
   - `💻 电脑模式`：通过加密通道将电脑端正在运行的 Antigravity 客户端完整界面与项目工作区无损透传到平板。
   - `📱 本地模式`：借助官方 `android_arm64` 版 `agy --hub`，断网或脱离电脑时在平板本地独立运行，界面体验与电脑端保持一致。
   - `☁️ 云端模式`：一键切换 `https://antigravity.google` 官方云端控制台。
2. **PC ⇄ 平板双向增量聊天记录同步**
   - **保留原始 UUID + 单调递增 `step_count` 增量同步**：基于 Node.js 内置 `node:sqlite` 与无依赖 Protobuf Wire 编解码（`shared/sync-store.cjs`）。
   - **安全并发**：使用只读 `VACUUM INTO` + gzip 快照导出，已存在会话通过 `ATTACH DATABASE` 事务原地合并，自动跳过运行中对话并滚动备份 `conversation_summaries.db`。
   - **跨端项目路径隔离与还原**：将 Windows / macOS / Linux 桌面项目 URI 存入 `sync-origins.json`；同步到平板时自动兼容 `default-cli-project`，从平板回传电脑时完整恢复桌面项目归属。
   - **双触发机制**：Wi-Fi 反向连接池或 USB `adb reverse` 建连即自动同步、连接期间每 45 秒增量检查，亦可在 App 内一键手动触发 **“🔁 立即同步双端聊天记录”**。
3. **穿透 Windows 防火墙的 Wi-Fi 反向连接池 + USB 双通道**
   - **无需在电脑防火墙放行入站端口**：电脑端通过 UDP `4403`（HMAC-SHA256）发现平板后，**主动向平板发起 8 条持久反向 TCP 连接**，并支持 USB `adb reverse tcp:14402 tcp:4402` 无感自动回退。
   - 通过本机 `/auth/mint` 自动换取引导凭证，平板浏览器/WebView 无需手动处理自签证书或复制 Token。
4. **扫码 / 6 位配对码一键安全配对**
   - 电脑端自动生成 256-bit `secret`，启动本机配对控制台 `http://127.0.0.1:4405`（或运行 `npm run pair`）。
   - **6 位数字配对码（ECDH `prime256v1` + `AES-256-GCM`）** 或 **`agypad://pair?...` 二维码直跳配对**，彻底告别手动拷贝 IP 和密钥。
5. **免 Root 兼容 + Root 增强自动识别**

| 能力项 | 免 Root 模式（标准 Termux） | Root 增强模式（KernelSU / Magisk） |
| :--- | :--- | :--- |
| 三模热切 & 原生 App 交互 | ✅ 完整支持 | ✅ 完整支持 |
| 6 位配对码 / 扫码配对 | ✅ 完整支持 | ✅ 完整支持 |
| 电脑 ⇄ 平板双向聊天记录同步 | ✅ 完整支持 | ✅ 完整支持 |
| Termux 后台保活与开机自启 | `termux-wake-lock` + `Termux:Boot` | `/data/adb/service.d` 系统级自启 |
| 桌面 CDP 侧边栏插件转发 (`:9229`) | ⚠️ 受系统限制禁用，自动降级 | ✅ 抽象套接字转发至 `DevToolsActivePort` |

---

## 整体架构

```mermaid
flowchart LR
  subgraph PC["电脑端 (Windows / macOS / Linux)"]
    HUB["Antigravity Desktop (HTTPS + /auth/mint)"]
    PCB["pc/pc-bridge.cjs<br/>本地控制台 :4405 / USB :4402"]
    PCS["shared/sync-store.cjs<br/>~/.gemini/antigravity"]
    HUB <--> PCB
    PCS <--> PCB
  end

  subgraph NET["HMAC-SHA256 加密传输（免入站防火墙）"]
    POOL["Wi-Fi 反向 TCP 池 (:4403)"]
    USB["USB adb reverse (14402 -> 4402)"]
  end

  subgraph PAD["安卓平板端"]
    PBRIDGE["pad-pc-bridge.mjs<br/>回环代理 :4402 / 配对控制 :4406"]
    PSYNC["pad-sync-daemon.cjs<br/>双向同步协调 :4404"]
    PLOCAL["agy --hub<br/>平板本地引擎 :4400"]
    PLAUNCH["agy-launcher.py<br/>总控 :4401 (+ Root CDP :9229)"]
    APK["MainActivity (WebView + 悬浮胶囊)"]
    PBRIDGE <--> PSYNC
    PSYNC <--> PLOCAL
    PLAUNCH <--> PBRIDGE
    PLAUNCH <--> PSYNC
    PLAUNCH <--> PLOCAL
    APK <--> PLAUNCH
    APK <--> PBRIDGE
    APK <--> PLOCAL
  end

  PCB -->|主动拨号| POOL -->|转发| PBRIDGE
  USB <--> PCB
  PBRIDGE -->|回退| USB
```

---

## 快速上手

### 1. 环境前置要求
- **电脑端**：[Node.js >= 22.13](https://nodejs.org/)（内置 `node:sqlite`，零外部依赖）与已安装的 Antigravity 客户端。
- **平板端**：Android 8.0+，已安装 [Termux](https://f-droid.org/packages/com.termux/)（免 Root 建议额外安装 `Termux:Boot`）。

### 2. 部署电脑端
- **Windows（PowerShell）**：
  ```powershell
  .\scripts\install-pc.ps1
  ```
  脚本将配置登录自启脚本并在浏览器打开本地配对控制台 **`http://127.0.0.1:4405`**。
- **macOS / Linux**：
  ```bash
  bash ./scripts/install-pc.sh
  ```
  或手动启动 / 发起配对：
  ```bash
  npm start       # 后台或前台运行电脑端桥接
  npm run pair    # 在终端直接打印二维码与 6 位数字配对码
  ```

### 3. 部署平板端
在平板 **Termux** 中拉取本仓库后运行安装脚本（无任何第三方依赖）：
```bash
bash ./scripts/install-pad-termux.sh
```
脚本会自动安装 Termux 所需工具、部署同步/桥接守护进程、`agypad` 管理命令与自启配置，并在本机编译签名 `com.antigravity.pad` 安装包：
- **有 Root**：自动静默安装 `AntigravityPad.apk` 并加入电池白名单；
- **无 Root**：自动调起系统安装器完成安装。

> 提示：如需使用 **「📱 平板本地引擎（离线模式）」** 及本地聊天双向同步，请从 Google 官方渠道安装适配 `android_arm64` 的 `agy` 可执行文件至 `~/.local/bin/agy` 并执行 `agy login`。仅使用 **「💻 远程连接电脑」** 时无需安装 `agy`。

### 4. 一键配对连接
1. 打开电脑端控制台 `http://127.0.0.1:4405`（或终端执行 `npm run pair`）。
2. 在平板打开 **反重力 / Antigravity** App，点击左下角模式胶囊 → **「🔗 配对电脑 / 查看连接状态」**：
   - 输入屏幕上的 **6 位数字配对码**，或点击 **「📷 相机扫码」** 扫描二维码直接跳转完成配对。
3. 配对完成后双端自动建立加密反向连接池并立即同步历史对话。

### 5. 已有环境升级（仅针对旧版桥接升级用户）
若平板已通过 USB 连接电脑，可直接在 Windows 执行：
```powershell
.\scripts\upgrade-connected-pad.ps1
```
会保留你现有的 `pc_bridge.json` 配对密钥与 `release.keystore` 签名证书，直接平滑覆盖升级至 v1.0.0。

---

## 本地测试
本项目自带完整的单元测试（涵盖 QR 矩阵与配对 URI 解析、本地 UDP 端口 ECDH + AES-256-GCM 6 位配对码握手、以及双端 SQLite WAL / Protobuf 双向增量同步与路径还原）：
```bash
npm test
```

---

## 开源合规声明
- 本仓库采用 **MIT License** 开源，仅包含跨端桥接代码、双向同步引擎、Android 原生容器源码、原创程序生成图标（`scripts/generate-icon.cjs`）及自动化安装脚本。
- **本仓库不包含也不分发** Google 官方闭源二进制文件（`agy`）、桌面客户端安装包或任何第三方插件源码；个人账号登录凭据与配对密钥均在用户本地生成，且已加入 `.gitignore`。
