#!/data/data/com.termux/files/usr/bin/python3
import json
import os
import re
import shutil
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

TERMUX_PREFIX = os.environ.get("PREFIX") or "/data/data/com.termux/files/usr"
if os.geteuid() != 0:
    TERMUX_HOME = os.environ.get("AGYPAD_TERMUX_HOME") or os.path.expanduser("~")
else:
    TERMUX_HOME = os.environ.get("AGYPAD_TERMUX_HOME") or "/data/data/com.termux/files/home"

TERMUX_TMP = os.environ.get("TMPDIR") or f"{TERMUX_PREFIX}/tmp"
SHARE_DIR = os.environ.get("AGYPAD_SHARE_DIR") or f"{TERMUX_HOME}/.local/share/antigravity-pad"
BIN_DIR = f"{TERMUX_HOME}/.local/bin"

IS_ROOT = os.geteuid() == 0
try:
    _home_stat = os.stat(TERMUX_HOME)
    TERMUX_UID = _home_stat.st_uid
    TERMUX_GID = _home_stat.st_gid
except OSError:
    TERMUX_UID = os.getuid()
    TERMUX_GID = os.getgid()

AGY_BIN = f"{BIN_DIR}/agy"
NODE_BIN = f"{TERMUX_PREFIX}/bin/node"
BRIDGE_SCRIPT = f"{TERMUX_HOME}/.gemini/config/plugins/usage-monitor/sidecars/panel/bridge-daemon.mjs"
BRIDGE_LOG = f"{TERMUX_TMP}/usage_bridge.log"
PC_BRIDGE_SCRIPT = f"{BIN_DIR}/pad-pc-bridge.mjs"
PC_BRIDGE_LOG = f"{TERMUX_TMP}/pad_pc_bridge.log"
SYNC_SCRIPT = f"{BIN_DIR}/pad-sync-daemon.cjs"
SYNC_LOG = f"{TERMUX_TMP}/pad_sync.log"
ZH_INJECT_PATH = f"{SHARE_DIR}/zh-inject.js"
DEVTOOLS_PORT_DIR = f"{TERMUX_HOME}/.config/Antigravity"
DEVTOOLS_PORT_FILE = f"{DEVTOOLS_PORT_DIR}/DevToolsActivePort"
LOG_PATH = f"{TERMUX_TMP}/agy_hub.log"
URL_PATH = f"{TERMUX_TMP}/agy_hub_url.txt"

HUB_HOST = "127.0.0.1"
HUB_PORT = 4400
LAUNCHER_HOST = "127.0.0.1"
LAUNCHER_PORT = 4401
PC_WEB_PORT = 4402
SYNC_PORT = 4404
PAIR_CTRL_PORT = 4406
CDP_RELAY_PORT = 9229
APP_PKG = "com.antigravity.pad"
TOKEN_RE = re.compile(r"(http://localhost:4400/#t=[A-Za-z0-9_-]+)")

_lock = threading.Lock()
_pc_lock = threading.Lock()
_sync_lock = threading.Lock()


def safe_chown(target_path):
    if not IS_ROOT:
        return
    try:
        os.chown(target_path, TERMUX_UID, TERMUX_GID)
    except OSError:
        pass


def acquire_wake_lock():
    if IS_ROOT:
        return
    wake_bin = shutil.which("termux-wake-lock") or f"{TERMUX_PREFIX}/bin/termux-wake-lock"
    if os.path.isfile(wake_bin):
        try:
            subprocess.Popen([wake_bin], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except OSError:
            pass


def tcp_ready(host=HUB_HOST, port=HUB_PORT, timeout=0.5):
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def read_saved_url():
    try:
        with open(URL_PATH, "r", encoding="utf-8") as f:
            u = f.read().strip()
        if TOKEN_RE.fullmatch(u):
            return u
    except OSError:
        pass
    return None


def write_saved_url(url):
    os.makedirs(TERMUX_TMP, exist_ok=True)
    with open(URL_PATH, "w", encoding="utf-8") as f:
        f.write(url + "\n")
    try:
        os.chmod(URL_PATH, 0o600)
    except OSError:
        pass


def ensure_devtools_port_file():
    if not IS_ROOT:
        return
    try:
        os.makedirs(DEVTOOLS_PORT_DIR, exist_ok=True)
        with open(DEVTOOLS_PORT_FILE, "w", encoding="utf-8") as f:
            f.write(f"{CDP_RELAY_PORT}\n")
        for p in (f"{TERMUX_HOME}/.config", DEVTOOLS_PORT_DIR, DEVTOOLS_PORT_FILE):
            safe_chown(p)
    except OSError:
        pass


def is_proc_running(substr):
    try:
        for entry in os.listdir("/proc"):
            if not entry.isdigit():
                continue
            try:
                with open(f"/proc/{entry}/cmdline", "rb") as f:
                    cmd = f.read().replace(b"\x00", b" ").decode("utf-8", "ignore")
                if substr in cmd:
                    return True
            except OSError:
                continue
    except OSError:
        pass
    return False


def kill_proc_matching(substr):
    if shutil.which("pkill"):
        subprocess.run(["pkill", "-f", substr], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
    elif os.path.isfile("/system/bin/pkill"):
        subprocess.run(["/system/bin/pkill", "-f", substr], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)


def find_app_pid(pkg=APP_PKG):
    target = pkg.encode("ascii")
    try:
        for entry in os.listdir("/proc"):
            if not entry.isdigit():
                continue
            try:
                with open(f"/proc/{entry}/cmdline", "rb") as f:
                    raw = f.read()
                if raw.split(b"\x00", 1)[0] == target:
                    return int(entry)
            except OSError:
                continue
    except OSError:
        pass
    return None


def _pipe_sockets(src, dst):
    try:
        while True:
            data = src.recv(65536)
            if not data:
                break
            dst.sendall(data)
    except OSError:
        pass
    finally:
        for s in (src, dst):
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                s.close()
            except OSError:
                pass


def handle_cdp_client(client_sock):
    pid = find_app_pid()
    if not pid:
        try:
            client_sock.close()
        except OSError:
            pass
        return

    unix_sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        unix_sock.connect(b"\x00webview_devtools_remote_" + str(pid).encode("ascii"))
    except OSError:
        for s in (unix_sock, client_sock):
            try:
                s.close()
            except OSError:
                pass
        return

    threading.Thread(target=_pipe_sockets, args=(client_sock, unix_sock), daemon=True).start()
    threading.Thread(target=_pipe_sockets, args=(unix_sock, client_sock), daemon=True).start()


def start_cdp_relay():
    if not IS_ROOT:
        return "non_root_disabled"
    ensure_devtools_port_file()
    try:
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv.bind((LAUNCHER_HOST, CDP_RELAY_PORT))
        srv.listen(32)
    except OSError:
        return "bind_failed"

    def _accept_loop():
        while True:
            try:
                client, _ = srv.accept()
                threading.Thread(target=handle_cdp_client, args=(client,), daemon=True).start()
            except OSError:
                time.sleep(0.2)

    threading.Thread(target=_accept_loop, daemon=True).start()
    return "root_active"


def spawn_as_termux(shell_cmd):
    bash_bin = f"{TERMUX_PREFIX}/bin/bash"
    if not os.path.isfile(bash_bin):
        bash_bin = shutil.which("bash") or "/system/bin/sh"
    if IS_ROOT and TERMUX_UID != 0 and os.path.isfile("/system/bin/su"):
        cmd = [
            "/system/bin/su",
            str(TERMUX_UID),
            "-g",
            str(TERMUX_GID),
            "-G",
            "3003",
            "-s",
            bash_bin,
            "-c",
            shell_cmd,
        ]
    else:
        cmd = [bash_bin, "-c", shell_cmd]

    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    threading.Thread(target=proc.wait, daemon=True).start()


def common_env_exports():
    cert_file = f"{TERMUX_PREFIX}/etc/tls/cert.pem"
    return (
        f"export HOME={TERMUX_HOME} "
        f"PREFIX={TERMUX_PREFIX} "
        f"TMPDIR={TERMUX_TMP} "
        f"AGYPAD_TERMUX_HOME={TERMUX_HOME} "
        f"AGYPAD_SHARE_DIR={SHARE_DIR} "
        f"PATH={BIN_DIR}:{TERMUX_PREFIX}/bin:/system/bin "
        f"SSL_CERT_FILE={cert_file}"
    )


def ensure_pc_bridge():
    if not os.path.isfile(PC_BRIDGE_SCRIPT) or not os.path.isfile(NODE_BIN):
        return
    with _pc_lock:
        if tcp_ready("127.0.0.1", PC_WEB_PORT, timeout=0.2) and tcp_ready("127.0.0.1", PAIR_CTRL_PORT, timeout=0.2):
            return
        os.makedirs(TERMUX_TMP, exist_ok=True)
        safe_chown(TERMUX_TMP)
        try:
            with open(PC_BRIDGE_LOG, "w", encoding="utf-8") as f:
                f.write("")
            safe_chown(PC_BRIDGE_LOG)
        except OSError:
            pass
        shell_cmd = f"{common_env_exports()}; cd {TERMUX_HOME} && exec {NODE_BIN} {PC_BRIDGE_SCRIPT} > {PC_BRIDGE_LOG} 2>&1"
        spawn_as_termux(shell_cmd)
        deadline = time.monotonic() + 3.5
        while time.monotonic() < deadline:
            if tcp_ready("127.0.0.1", PC_WEB_PORT, timeout=0.25):
                return
            time.sleep(0.15)


def ensure_sync_daemon():
    if not os.path.isfile(SYNC_SCRIPT) or not os.path.isfile(NODE_BIN):
        return
    with _sync_lock:
        if tcp_ready("127.0.0.1", SYNC_PORT, timeout=0.25) and is_proc_running("pad-sync-daemon.cjs"):
            return
        os.makedirs(TERMUX_TMP, exist_ok=True)
        safe_chown(TERMUX_TMP)
        try:
            with open(SYNC_LOG, "w", encoding="utf-8") as f:
                f.write("")
            safe_chown(SYNC_LOG)
        except OSError:
            pass
        shell_cmd = f"{common_env_exports()}; cd {TERMUX_HOME} && exec {NODE_BIN} {SYNC_SCRIPT} > {SYNC_LOG} 2>&1"
        spawn_as_termux(shell_cmd)
        deadline = time.monotonic() + 3.5
        while time.monotonic() < deadline:
            if tcp_ready("127.0.0.1", SYNC_PORT, timeout=0.25):
                return
            time.sleep(0.15)


def ensure_bridge_daemon():
    if not IS_ROOT:
        return
    if not os.path.isfile(BRIDGE_SCRIPT) or not os.path.isfile(NODE_BIN):
        return
    if is_proc_running("bridge-daemon.mjs"):
        return

    ensure_devtools_port_file()
    os.makedirs(TERMUX_TMP, exist_ok=True)
    safe_chown(TERMUX_TMP)
    try:
        with open(BRIDGE_LOG, "w", encoding="utf-8") as f:
            f.write("")
        safe_chown(BRIDGE_LOG)
    except OSError:
        pass

    shell_cmd = (
        f"{common_env_exports()} ANTIGRAVITY_DEVTOOLS_PORT={CDP_RELAY_PORT}; "
        f"cd {TERMUX_HOME} && exec {NODE_BIN} {BRIDGE_SCRIPT} > {BRIDGE_LOG} 2>&1"
    )
    spawn_as_termux(shell_cmd)


def local_http_json(port, path, method="GET", body_bytes=None, timeout=5.0):
    headers = {"Accept": "application/json"}
    if body_bytes is not None:
        headers["Content-Type"] = "application/json; charset=utf-8"
        headers["Content-Length"] = str(len(body_bytes))
    req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=body_bytes, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
            return resp.status, json.loads(raw)
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", "replace")
        try:
            data = json.loads(raw)
        except Exception:
            data = {"ok": False, "error": f"HTTP {err.code}: {raw}"}
        return err.code, data
    except Exception as exc:
        return 503, {"ok": False, "error": str(exc)}


def call_sync_api(path, timeout=5.0):
    ensure_pc_bridge()
    ensure_sync_daemon()
    return local_http_json(SYNC_PORT, path, method="GET", timeout=timeout)


def trigger_sync_async(reason):
    def _worker():
        call_sync_api(f"/api/trigger?reason={reason}", timeout=2.0)

    threading.Thread(target=_worker, daemon=True).start()


def ensure_hub(force_restart=False):
    if not os.path.isfile(AGY_BIN):
        raise RuntimeError(f"未检测到官方 agy CLI ({AGY_BIN})，请先在 Termux 安装官方 Antigravity CLI 并登录账号")
    with _lock:
        if not force_restart and tcp_ready():
            saved = read_saved_url()
            if saved:
                ensure_bridge_daemon()
                return saved

        kill_proc_matching("/.local/bin/agy --hub")
        if force_restart:
            kill_proc_matching("bridge-daemon.mjs")
        time.sleep(0.3)

        os.makedirs(TERMUX_TMP, exist_ok=True)
        safe_chown(TERMUX_TMP)
        try:
            with open(LOG_PATH, "w", encoding="utf-8") as f:
                f.write("")
            safe_chown(LOG_PATH)
        except OSError:
            pass

        shell_cmd = f"{common_env_exports()}; cd {TERMUX_HOME} && exec {AGY_BIN} --hub > {LOG_PATH} 2>&1"
        spawn_as_termux(shell_cmd)

        deadline = time.monotonic() + 18.0
        found_url = None
        while time.monotonic() < deadline:
            if not found_url:
                try:
                    with open(LOG_PATH, "r", encoding="utf-8", errors="ignore") as f:
                        content = f.read()
                    m = TOKEN_RE.search(content)
                    if m:
                        found_url = m.group(1)
                except OSError:
                    pass
            if found_url and tcp_ready():
                write_saved_url(found_url)
                ensure_bridge_daemon()
                return found_url
            time.sleep(0.25)

        raise RuntimeError("Timed out waiting for agy --hub on 127.0.0.1:4400")


def query_pc_status():
    ensure_pc_bridge()
    ensure_bridge_daemon()
    ensure_sync_daemon()
    trigger_sync_async("pc_status")
    code, data = local_http_json(PC_WEB_PORT, "/__pad_bridge__/mint", method="GET", timeout=5.0)
    if code >= 400 or not data.get("ok") or not data.get("token"):
        return code if code >= 400 else 503, {
            "ok": False,
            "unpaired": bool(data.get("unpaired", False)),
            "error": data.get("error") or "电脑端未返回登录凭证",
        }
    return 200, {
        "ok": True,
        "pcName": data.get("pcName") or "PC",
        "url": f"http://localhost:{PC_WEB_PORT}/#t={data['token']}",
    }


CDP_MODE = "unknown"


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        return

    def _send_json(self, status, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)

    def _send_redirect(self, location):
        self.send_response(302)
        self.send_header("Location", location)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_POST(self):
        parsed = urlparse(self.path)
        if parsed.path == "/api/pair":
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > 65536:
                self._send_json(400, {"ok": False, "error": "invalid body length"})
                return
            raw_body = self.rfile.read(length)
            try:
                payload = json.loads(raw_body.decode("utf-8"))
            except Exception:
                self._send_json(400, {"ok": False, "error": "invalid json"})
                return

            ensure_pc_bridge()
            ensure_sync_daemon()
            target = "/pair-pin" if payload.get("pin") else "/pair-uri"
            code, res_obj = local_http_json(PAIR_CTRL_PORT, target, method="POST", body_bytes=raw_body, timeout=10.0)
            self._send_json(code, res_obj)
            return

        self._send_json(404, {"ok": False, "error": "not found"})

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/healthz":
            body = b"ok\n"
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
            return

        if parsed.path == "/zh-inject.js":
            try:
                with open(ZH_INJECT_PATH, "rb") as f:
                    body = f.read()
            except OSError:
                body = b"/* zh-inject not installed */\n"
            self.send_response(200)
            self.send_header("Content-Type", "application/javascript; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            self.wfile.write(body)
            return

        if parsed.path == "/api/runtime-info":
            ensure_pc_bridge()
            ensure_sync_daemon()
            _, pair_info = local_http_json(PAIR_CTRL_PORT, "/status", timeout=2.0)
            _, sync_info = local_http_json(SYNC_PORT, "/api/status", timeout=2.0)
            self._send_json(200, {
                "ok": True,
                "isRoot": IS_ROOT,
                "cdpMode": CDP_MODE,
                "uid": TERMUX_UID,
                "pairing": pair_info,
                "sync": sync_info,
            })
            return

        if parsed.path == "/api/status":
            try:
                call_sync_api("/api/sync?reason=enter_local", timeout=6.0)
            except Exception:
                pass
            try:
                url = ensure_hub(force_restart=False)
                self._send_json(200, {"ok": True, "url": url})
            except Exception as exc:
                self._send_json(500, {"ok": False, "error": str(exc)})
            return

        if parsed.path == "/api/pc-status":
            status_code, payload = query_pc_status()
            self._send_json(status_code, payload)
            return

        if parsed.path == "/api/sync":
            qs = parse_qs(parsed.query)
            reason = (qs.get("reason") or ["manual"])[0]
            status_code, payload = call_sync_api(f"/api/sync?reason={reason}", timeout=90.0)
            self._send_json(status_code, payload)
            return

        if parsed.path == "/api/sync-status":
            status_code, payload = call_sync_api("/api/status", timeout=5.0)
            self._send_json(status_code, payload)
            return

        if parsed.path == "/api/reload-hub-idle":
            try:
                if tcp_ready():
                    url = ensure_hub(force_restart=True)
                    self._send_json(200, {"ok": True, "restarted": True, "url": url})
                else:
                    self._send_json(200, {"ok": True, "restarted": False})
            except Exception as exc:
                self._send_json(500, {"ok": False, "error": str(exc)})
            return

        if parsed.path == "/":
            try:
                url = ensure_hub(force_restart=False)
                self._send_redirect(url)
            except Exception as exc:
                self._send_json(500, {"ok": False, "error": str(exc)})
            return

        if parsed.path == "/restart":
            try:
                url = ensure_hub(force_restart=True)
                self._send_redirect(url)
            except Exception as exc:
                self._send_json(500, {"ok": False, "error": str(exc)})
            return

        if parsed.path == "/open-browser":
            qs = parse_qs(parsed.query)
            target = (qs.get("url") or [""])[0]
            if target.startswith("https://") or target.startswith("http://"):
                if shutil.which("termux-open-url"):
                    subprocess.Popen(["termux-open-url", target], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                else:
                    subprocess.Popen(
                        ["/system/bin/am", "start", "-a", "android.intent.action.VIEW", "-d", target],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
                self._send_json(200, {"ok": True})
            else:
                self._send_json(400, {"ok": False, "error": "invalid url"})
            return

        self._send_json(404, {"ok": False, "error": "not found"})


def main():
    global CDP_MODE
    acquire_wake_lock()
    CDP_MODE = start_cdp_relay()
    ensure_pc_bridge()
    ensure_sync_daemon()
    ThreadingHTTPServer.allow_reuse_address = True
    server = ThreadingHTTPServer((LAUNCHER_HOST, LAUNCHER_PORT), Handler)
    print(f"[agy-launcher] Listening on http://{LAUNCHER_HOST}:{LAUNCHER_PORT} (isRoot={IS_ROOT}, cdpMode={CDP_MODE})")
    server.serve_forever()


if __name__ == "__main__":
    main()
