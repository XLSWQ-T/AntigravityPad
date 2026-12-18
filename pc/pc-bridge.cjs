'use strict';

const crypto = require('node:crypto');
const dgram = require('node:dgram');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');

function resolveSharedModule(filename) {
  const candidates = [
    path.join(__dirname, '..', 'shared', filename),
    path.join(__dirname, 'shared', filename),
    path.join(__dirname, filename),
  ];
  for (const cand of candidates) {
    if (fs.existsSync(cand)) return require(cand);
  }
  throw new Error(`Unable to locate shared module: ${filename}`);
}

const { createSyncStore, normalizeUuid } = resolveSharedModule('sync-store.cjs');
const {
  buildPairingUri,
  completePcPairOffer,
  createPcPairSession,
  renderQrSvg,
  renderQrTerminal,
} = resolveSharedModule('qr-svg.cjs');

const CONFIG_PATH = path.resolve(process.env.AGYPAD_PC_CONFIG || path.join(__dirname, 'config.json'));
const ANTIGRAVITY_DIR = path.resolve(
  process.env.ANTIGRAVITY_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity')
);
const DAEMON_DIR = path.join(ANTIGRAVITY_DIR, 'daemon');
const TARGET_POOL = 8;
const MAX_SYNC_BODY_BYTES = 96 * 1024 * 1024;

function loadOrCreateConfig() {
  let cfg = null;
  if (fs.existsSync(CONFIG_PATH)) {
    cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } else {
    cfg = {
      secret: crypto.randomBytes(32).toString('hex'),
      lastPadIp: '',
      padPort: 4403,
      usbLoopbackPort: 4402,
      portalPort: 4405,
    };
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(cfg, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    console.log(`[pc-bridge] Generated new bridge secret at ${CONFIG_PATH}`);
  }
  if (!cfg.secret || !/^[0-9a-f]{64}$/i.test(String(cfg.secret))) {
    throw new Error(`Invalid or missing 64-hex secret in ${CONFIG_PATH}`);
  }
  return cfg;
}

function getLanIPv4Addresses() {
  const ips = [];
  const nics = os.networkInterfaces();
  for (const list of Object.values(nics)) {
    for (const info of list || []) {
      if (info.family === 'IPv4' && !info.internal && info.address) {
        ips.push(info.address);
      }
    }
  }
  // Prefer private LAN ranges (192.168.*, 10.*, 172.16-31.*) over link-local
  ips.sort((a, b) => {
    const score = (ip) => {
      if (ip.startsWith('192.168.')) return 0;
      if (ip.startsWith('10.')) return 1;
      if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 2;
      if (ip.startsWith('169.254.')) return 9;
      return 5;
    };
    return score(a) - score(b);
  });
  return ips;
}

function getBroadcastTargets() {
  const targets = new Set(['255.255.255.255']);
  const nics = os.networkInterfaces();
  for (const list of Object.values(nics)) {
    for (const info of list || []) {
      if (info.family !== 'IPv4' || info.internal || !info.address || !info.netmask) continue;
      const ipParts = info.address.split('.').map(Number);
      const maskParts = info.netmask.split('.').map(Number);
      if (ipParts.length === 4 && maskParts.length === 4) {
        const bcast = ipParts.map((p, i) => (p | (~maskParts[i] & 255))).join('.');
        targets.add(bcast);
      }
    }
  }
  return Array.from(targets);
}

function portalJsonRequest(portalPort, method, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port: portalPort, path: reqPath, method, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve({ statusCode: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') });
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.setTimeout(2500, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function runCliPairCommand(cfg) {
  const portalPort = Number(cfg.portalPort || 4405);
  try {
    const res = await portalJsonRequest(portalPort, 'POST', '/api/pair/start');
    if (res.statusCode === 200 && res.data?.ok) {
      const info = res.data;
      const prevPairedAt = Number(info.lastPairedAtMs || 0);
      console.log('');
      console.log('=== AntigravityPad 电脑端配对 ===');
      console.log(`电脑名称 : ${info.pcName}`);
      console.log(`6位配对码: ${info.pin}  (5分钟内有效，平板 App 中点击「配对电脑」直接输入即可)`);
      console.log(`网页控制台: http://127.0.0.1:${portalPort}`);
      console.log(`配对链接 : ${info.pairUri}`);
      console.log('');
      console.log(renderQrTerminal(info.pairUri));
      console.log('');
      console.log('正在等待平板确认配对（按 Ctrl+C 可退出等待，后台服务将继续运行）...');
      const deadline = Number(info.expiresAtMs || Date.now() + 300000);
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1500));
        try {
          const st = await portalJsonRequest(portalPort, 'GET', '/api/status');
          if (st.data?.lastPairedAtMs && Number(st.data.lastPairedAtMs) > prevPairedAt) {
            console.log(`\n✅ 配对成功！已连接平板 IP: ${st.data.pairedPadIp}`);
            return true;
          }
        } catch {
          break;
        }
      }
      return true;
    }
  } catch {
    // Daemon not running yet -> caller will start daemon and auto-open pairing session
  }
  return false;
}

async function main() {
  const wantPair = process.argv.includes('--pair');
  const cfg = loadOrCreateConfig();
  const PORTAL_PORT = Number(cfg.portalPort || 4405);

  if (wantPair) {
    const attached = await runCliPairCommand(cfg);
    if (attached) return;
  }

  const SECRET = String(cfg.secret);
  const PAD_PORT = Number(cfg.padPort || 4403);
  const USB_LOOPBACK_PORT = Number(cfg.usbLoopbackPort || 4402);
  let currentPadIp = String(cfg.lastPadIp || '').trim();
  let lastPairedAtMs = 0;

  const pcSyncStore = createSyncStore({
    clientId: 'desktop',
    clientRoot: ANTIGRAVITY_DIR,
    stateDir: path.join(path.dirname(CONFIG_PATH), 'sync-state'),
  });

  function hmacHex(msg) {
    return crypto.createHmac('sha256', SECRET).update(msg).digest('hex');
  }

  function timingSafeHexEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
    return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  }

  const seenUsbNonces = [];
  const seenUsbSet = new Set();
  function recordUsbNonce(nonce) {
    if (!nonce || seenUsbSet.has(nonce)) return false;
    seenUsbSet.add(nonce);
    seenUsbNonces.push(nonce);
    if (seenUsbNonces.length > 256) {
      seenUsbSet.delete(seenUsbNonces.shift());
    }
    return true;
  }

  function saveConfigIp(ip) {
    if (!ip || ip === currentPadIp) return;
    currentPadIp = ip;
    try {
      cfg.lastPadIp = ip;
      fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(cfg, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // ignore
    }
  }

  function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err && err.code === 'EPERM';
    }
  }

  function mintTokenForCandidate(httpsPort, csrfToken) {
    return new Promise((resolve) => {
      const payload = '{}';
      const req = https.request(
        {
          hostname: '127.0.0.1',
          port: httpsPort,
          path: '/auth/mint',
          method: 'POST',
          rejectUnauthorized: false,
          agent: false,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
            'x-codeium-csrf-token': csrfToken,
          },
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            if (body.length < 4096) body += chunk;
          });
          res.on('end', () => {
            if (res.statusCode !== 200) {
              resolve(null);
              return;
            }
            try {
              const parsed = JSON.parse(body);
              if (parsed && typeof parsed.bootstrapToken === 'string' && parsed.bootstrapToken) {
                resolve(parsed.bootstrapToken);
                return;
              }
            } catch {
              // ignore
            }
            resolve(null);
          });
        }
      );
      req.setTimeout(1500, () => req.destroy());
      req.on('error', () => resolve(null));
      req.end(payload);
    });
  }

  let cachedHub = null;

  async function findLiveWindowsHubAndMint() {
    let entries = [];
    try {
      entries = fs
        .readdirSync(DAEMON_DIR)
        .filter((name) => /^hub_\d+\.json$/i.test(name))
        .map((name) => {
          const full = path.join(DAEMON_DIR, name);
          const st = fs.statSync(full);
          return { full, mtimeMs: st.mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
    } catch {
      entries = [];
    }

    if (cachedHub) {
      const tok = await mintTokenForCandidate(cachedHub.httpsPort, cachedHub.csrfToken);
      if (tok) {
        cachedHub.checkedAt = Date.now();
        return { ...cachedHub, bootstrapToken: tok };
      }
      cachedHub = null;
    }

    for (const item of entries) {
      let data;
      try {
        data = JSON.parse(fs.readFileSync(item.full, 'utf8'));
      } catch {
        continue;
      }
      const httpsPort = Number(data?.httpsPort || 0);
      const pid = Number(data?.pid || 0);
      const csrfToken = String(data?.csrfToken || '').trim();
      if (!httpsPort || !csrfToken || !isPidAlive(pid)) continue;
      const tok = await mintTokenForCandidate(httpsPort, csrfToken);
      if (tok) {
        cachedHub = { httpsPort, csrfToken, pid, checkedAt: Date.now() };
        return { ...cachedHub, bootstrapToken: tok };
      }
    }
    return null;
  }

  async function getActiveHub(forceRefresh = false) {
    if (!forceRefresh && cachedHub && Date.now() - cachedHub.checkedAt < 10000) {
      return cachedHub;
    }
    return findLiveWindowsHubAndMint();
  }

  const httpsAgent = new https.Agent({
    keepAlive: true,
    rejectUnauthorized: false,
    maxSockets: 64,
  });

  function rewriteUpstreamHeaders(rawHeaders, upstreamOrigin, clientOrigin) {
    const out = {};
    for (const [k, v] of Object.entries(rawHeaders || {})) {
      const lk = k.toLowerCase();
      if (lk === 'access-control-allow-origin' && v === upstreamOrigin && clientOrigin) {
        out[k] = clientOrigin;
        continue;
      }
      if (lk === 'location' && typeof v === 'string' && v.startsWith(upstreamOrigin)) {
        out[k] = v.slice(upstreamOrigin.length) || '/';
        continue;
      }
      out[k] = v;
    }
    return out;
  }

  function sendJson(res, status, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body, 'utf8'),
      'Cache-Control': 'no-store',
    });
    res.end(body);
  }

  function readJsonBody(req, maxBytes = MAX_SYNC_BODY_BYTES) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      let done = false;
      req.on('data', (chunk) => {
        if (done) return;
        total += chunk.length;
        if (total > maxBytes) {
          done = true;
          reject(new Error('Payload too large'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (done) return;
        done = true;
        try {
          const raw = Buffer.concat(chunks).toString('utf8');
          resolve(JSON.parse(raw || '{}'));
        } catch (err) {
          reject(err);
        }
      });
      req.on('error', (err) => {
        if (done) return;
        done = true;
        reject(err);
      });
    });
  }

  async function handleHttp(req, res) {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = reqUrl.pathname;

    if (pathname === '/__pad_bridge__/sync/ping') {
      sendJson(res, 200, { ok: true, pcName: os.hostname(), clientId: 'desktop', nowMs: Date.now() });
      return;
    }

    if (pathname === '/__pad_bridge__/sync/manifest' && req.method === 'GET') {
      try {
        sendJson(res, 200, pcSyncStore.listManifest());
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err.message });
      }
      return;
    }

    if (pathname === '/__pad_bridge__/sync/export' && req.method === 'GET') {
      try {
        const cid = normalizeUuid(reqUrl.searchParams.get('cid'));
        if (!cid) {
          sendJson(res, 400, { ok: false, error: 'invalid_cid' });
          return;
        }
        const bundle = pcSyncStore.exportConversation(cid);
        sendJson(res, bundle.ok ? 200 : 404, bundle);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err.message });
      }
      return;
    }

    if (pathname === '/__pad_bridge__/sync/import' && req.method === 'POST') {
      try {
        const bundle = await readJsonBody(req);
        const result = pcSyncStore.importConversation(bundle);
        if (result.ok) {
          console.log(`[pc-bridge] Imported conversation ${result.cid} (${result.stepCount} steps) from Pad`);
        }
        sendJson(res, result.error ? 400 : 200, result);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err.message });
      }
      return;
    }

    if (pathname === '/__pad_bridge__/mint') {
      try {
        const hub = await findLiveWindowsHubAndMint();
        if (!hub) {
          sendJson(res, 503, {
            ok: false,
            error: '电脑端 Antigravity 客户端未运行，请先打开电脑上的 Antigravity',
          });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          pcName: os.hostname(),
          httpsPort: hub.httpsPort,
          token: hub.bootstrapToken,
        });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err.message });
      }
      return;
    }

    const hub = await getActiveHub(false);
    if (!hub) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('PC Antigravity hub not running');
      return;
    }

    const upstreamOrigin = `https://127.0.0.1:${hub.httpsPort}`;
    const clientOrigin = req.headers.origin ? String(req.headers.origin) : '';
    const fwdHeaders = { ...req.headers, host: `127.0.0.1:${hub.httpsPort}` };
    if (fwdHeaders.origin) {
      fwdHeaders.origin = upstreamOrigin;
    }
    if (typeof fwdHeaders.referer === 'string') {
      fwdHeaders.referer = fwdHeaders.referer
        .replace(/^http:\/\/localhost:4402/i, upstreamOrigin)
        .replace(/^http:\/\/127\.0\.0\.1:4402/i, upstreamOrigin);
    }

    const upReq = https.request(
      {
        hostname: '127.0.0.1',
        port: hub.httpsPort,
        path: req.url,
        method: req.method,
        headers: fwdHeaders,
        agent: httpsAgent,
        rejectUnauthorized: false,
      },
      (upRes) => {
        const headersOut = rewriteUpstreamHeaders(upRes.headers, upstreamOrigin, clientOrigin);
        res.writeHead(upRes.statusCode || 502, headersOut);
        upRes.pipe(res);
      }
    );

    upReq.on('error', () => {
      cachedHub = null;
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Upstream proxy error');
      } else {
        res.destroy();
      }
    });

    req.pipe(upReq);
  }

  async function handleUpgrade(req, socket, head) {
    socket.setNoDelay(true);
    const hub = await getActiveHub(false);
    if (!hub) {
      socket.destroy();
      return;
    }

    const upstreamOrigin = `https://127.0.0.1:${hub.httpsPort}`;
    const tlsSock = tls.connect(
      {
        host: '127.0.0.1',
        port: hub.httpsPort,
        rejectUnauthorized: false,
      },
      () => {
        tlsSock.setNoDelay(true);
        const lines = [`${req.method || 'GET'} ${req.url} HTTP/${req.httpVersion || '1.1'}`];
        const raw = req.rawHeaders || [];
        let sawHost = false;
        for (let i = 0; i + 1 < raw.length; i += 2) {
          const key = raw[i];
          let val = raw[i + 1];
          const lk = key.toLowerCase();
          if (lk === 'host') {
            val = `127.0.0.1:${hub.httpsPort}`;
            sawHost = true;
          } else if (lk === 'origin') {
            val = upstreamOrigin;
          }
          lines.push(`${key}: ${val}`);
        }
        if (!sawHost) lines.push(`Host: 127.0.0.1:${hub.httpsPort}`);
        lines.push('', '');
        tlsSock.write(lines.join('\r\n'));
        if (head && head.length > 0) tlsSock.write(head);

        socket.pipe(tlsSock);
        tlsSock.pipe(socket);
      }
    );

    const cleanup = () => {
      if (!socket.destroyed) socket.destroy();
      if (!tlsSock.destroyed) tlsSock.destroy();
    };
    tlsSock.on('error', cleanup);
    socket.on('error', cleanup);
    tlsSock.on('close', cleanup);
    socket.on('close', cleanup);
  }

  const httpServer = http.createServer(handleHttp);
  httpServer.on('upgrade', handleUpgrade);

  // USB Loopback Server on 127.0.0.1:4402
  const usbServer = net.createServer((sock) => {
    sock.setNoDelay(true);
    let buf = Buffer.alloc(0);
    let authed = false;
    const timer = setTimeout(() => {
      if (!authed) sock.destroy();
    }, 3000);

    const onData = (chunk) => {
      if (authed) return;
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > 256) {
        clearTimeout(timer);
        sock.destroy();
        return;
      }
      const nl = buf.indexOf(0x0a);
      if (nl === -1) return;
      clearTimeout(timer);
      sock.removeListener('data', onData);
      const line = buf.subarray(0, nl).toString('utf8').trim();
      const rest = buf.subarray(nl + 1);
      const parts = line.split(' ');
      if (parts.length !== 3 || parts[0] !== 'AGY_USB') {
        sock.destroy();
        return;
      }
      const [, nonce, sig] = parts;
      if (!timingSafeHexEqual(sig, hmacHex(`usb:${nonce}`)) || !recordUsbNonce(nonce)) {
        sock.destroy();
        return;
      }
      authed = true;
      sock.write('OK\n', (err) => {
        if (err) {
          sock.destroy();
          return;
        }
        sock.pause();
        if (rest.length > 0) sock.unshift(rest);
        httpServer.emit('connection', sock);
        sock.resume();
      });
    };
    sock.on('data', onData);
    sock.on('error', () => clearTimeout(timer));
  });
  usbServer.listen(USB_LOOPBACK_PORT, '127.0.0.1', () => {
    console.log(`[pc-bridge] USB loopback listening on 127.0.0.1:${USB_LOOPBACK_PORT}`);
  });

  // Reverse Pool Client -> Tablet :4403
  let discoveringPromise = null;
  function discoverPadIp() {
    if (discoveringPromise) return discoveringPromise;
    discoveringPromise = new Promise((resolve) => {
      const udp = dgram.createSocket('udp4');
      const nonce = crypto.randomBytes(12).toString('hex');
      const packet = Buffer.from(`AGY_DISCOVER:${nonce}:${hmacHex(`discover:${nonce}`)}`, 'utf8');
      const expectedSig = hmacHex(`pad:${nonce}`);
      let finished = false;

      const done = (ip) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        try { udp.close(); } catch {}
        discoveringPromise = null;
        if (ip) saveConfigIp(ip);
        resolve(ip);
      };

      const timer = setTimeout(() => done(null), 1500);
      udp.on('error', () => done(null));
      udp.on('message', (msg, rinfo) => {
        const parts = msg.toString('utf8').trim().split(':');
        if (parts.length !== 3 || parts[0] !== 'AGY_PAD' || parts[1] !== nonce) return;
        if (!timingSafeHexEqual(parts[2], expectedSig)) return;
        done(rinfo.address);
      });
      udp.bind(0, () => {
        try { udp.setBroadcast(true); } catch {}
        for (const target of getBroadcastTargets()) {
          udp.send(packet, PAD_PORT, target);
        }
      });
    });
    return discoveringPromise;
  }

  const idleSockets = new Set();
  let pendingDials = 0;
  let consecutiveFails = 0;

  function dialOnePoolSocket() {
    if (!currentPadIp) return;
    pendingDials += 1;
    const sock = net.createConnection({ host: currentPadIp, port: PAD_PORT });
    sock.setNoDelay(true);
    sock.setKeepAlive(true, 15000);

    let state = 'handshake';
    let buf = Buffer.alloc(0);
    const dialTimer = setTimeout(() => {
      if (state === 'handshake') sock.destroy();
    }, 4000);

    const onConnect = () => {
      consecutiveFails = 0;
      const nonce = crypto.randomBytes(12).toString('hex');
      sock.write(`AGY_POOL ${nonce} ${hmacHex(`pool:${nonce}`)}\n`);
    };

    const onError = () => {
      clearTimeout(dialTimer);
      if (state === 'handshake') consecutiveFails += 1;
      idleSockets.delete(sock);
    };

    const onClose = () => {
      clearTimeout(dialTimer);
      if (state === 'handshake') pendingDials = Math.max(0, pendingDials - 1);
      idleSockets.delete(sock);
      if (state === 'handshake' && consecutiveFails >= 2) {
        consecutiveFails = 0;
        void discoverPadIp().then((ip) => {
          if (ip) replenishPool();
        });
      }
    };

    const onData = (chunk) => {
      if (state === 'active') return;
      buf = Buffer.concat([buf, chunk]);
      if (state === 'handshake') {
        if (buf.length > 128) {
          clearTimeout(dialTimer);
          sock.destroy();
          return;
        }
        const nl = buf.indexOf(0x0a);
        if (nl === -1) return;
        const line = buf.subarray(0, nl).toString('utf8').trim();
        buf = buf.subarray(nl + 1);
        clearTimeout(dialTimer);
        if (line !== 'OK') {
          sock.destroy();
          return;
        }
        state = 'idle';
        pendingDials = Math.max(0, pendingDials - 1);
        idleSockets.add(sock);
      }

      if (state === 'idle' && buf.length > 0) {
        const nl = buf.indexOf(0x0a);
        if (nl === -1) {
          if (buf.length > 64) sock.destroy();
          return;
        }
        const cmd = buf.subarray(0, nl).toString('utf8').trim();
        const rest = buf.subarray(nl + 1);
        if (cmd !== 'GO') {
          sock.destroy();
          return;
        }
        state = 'active';
        idleSockets.delete(sock);
        sock.removeListener('data', onData);
        sock.removeListener('connect', onConnect);
        sock.removeListener('error', onError);
        sock.removeListener('close', onClose);
        replenishPool();
        sock.pause();
        if (rest.length > 0) sock.unshift(rest);
        httpServer.emit('connection', sock);
        sock.resume();
      }
    };

    sock.on('connect', onConnect);
    sock.on('data', onData);
    sock.on('error', onError);
    sock.on('close', onClose);
  }

  function replenishPool() {
    if (!currentPadIp) {
      void discoverPadIp().then((ip) => {
        if (ip) replenishPool();
      });
      return;
    }
    while (idleSockets.size + pendingDials < TARGET_POOL) {
      dialOnePoolSocket();
    }
  }

  // -------------------------------------------------------------------------
  // Firewall-bypassing 6-digit PIN + ECDH Pairing Session & Local Portal (:4405)
  // -------------------------------------------------------------------------

  let activePair = null;

  function stopPinPairingSession() {
    if (!activePair) return;
    clearInterval(activePair.broadcastTimer);
    clearTimeout(activePair.expiryTimer);
    try {
      activePair.udp.close();
    } catch {
      // ignore
    }
    activePair = null;
  }

  function startPinPairingSession() {
    stopPinPairingSession();
    const session = createPcPairSession({ pcName: os.hostname(), ttlMs: 5 * 60 * 1000 });
    const udp = dgram.createSocket('udp4');
    const packetBuf = Buffer.from(session.packet, 'utf8');

    const broadcastOnce = () => {
      const targets = new Set(getBroadcastTargets());
      if (currentPadIp) targets.add(currentPadIp);
      for (const target of targets) {
        try {
          udp.send(packetBuf, PAD_PORT, target);
        } catch {
          // ignore
        }
      }
    };

    udp.on('error', () => {
      stopPinPairingSession();
    });

    udp.on('message', (msg, rinfo) => {
      if (!activePair || activePair.session !== session) return;
      const res = completePcPairOffer(session, msg.toString('utf8'), SECRET);
      if (!res.ok) return;
      udp.send(Buffer.from(res.packet, 'utf8'), rinfo.port, rinfo.address, () => {
        saveConfigIp(rinfo.address);
        lastPairedAtMs = Date.now();
        console.log(`[pc-bridge] Paired with tablet ${rinfo.address} via 6-digit PIN`);
        stopPinPairingSession();
        replenishPool();
      });
    });

    udp.bind(0, () => {
      try {
        udp.setBroadcast(true);
      } catch {
        // ignore
      }
      broadcastOnce();
    });

    const broadcastTimer = setInterval(broadcastOnce, 1500);
    const expiryTimer = setTimeout(() => {
      if (activePair && activePair.session === session) {
        stopPinPairingSession();
      }
    }, 5 * 60 * 1000);

    activePair = { session, udp, broadcastTimer, expiryTimer };
    return session;
  }

  function getPortalStatusSnapshot() {
    const lanIps = getLanIPv4Addresses();
    const primaryIp = lanIps[0] || '';
    const pairUri = buildPairingUri({ ip: primaryIp, port: PAD_PORT, secretHex: SECRET, pcName: os.hostname() });
    let conversationCount = 0;
    try {
      conversationCount = pcSyncStore.listManifest().items?.length || 0;
    } catch {
      conversationCount = 0;
    }
    return {
      ok: true,
      pcName: os.hostname(),
      lanIps,
      padPort: PAD_PORT,
      pairedPadIp: currentPadIp,
      poolConnected: idleSockets.size > 0,
      idleSockets: idleSockets.size,
      hubRunning: Boolean(cachedHub),
      conversationCount,
      pairUri,
      lastPairedAtMs,
      activePin: activePair ? activePair.session.pin : '',
      pinExpiresAtMs: activePair ? activePair.session.expiresAtMs : 0,
    };
  }

  function renderPortalHtml(status) {
    const qrSvg = renderQrSvg(status.pairUri, { quiet: 3, scale: 5 });
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AntigravityPad 电脑端配对与状态台</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; padding: 24px; background: #131314; color: #e8eaed; font-family: system-ui, -apple-system, sans-serif; }
  .wrap { max-width: 780px; margin: 0 auto; display: grid; gap: 18px; }
  .card { background: #1e1f22; border: 1px solid #2e3136; border-radius: 16px; padding: 20px; }
  h1 { margin: 0 0 6px; font-size: 20px; }
  .sub { color: #9aa0a6; font-size: 13px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 18px; align-items: start; }
  .qr { background: #fff; padding: 12px; border-radius: 12px; display: inline-block; }
  .pin-box { font-size: 36px; font-weight: 700; letter-spacing: 8px; color: #8ab4f8; margin: 12px 0; font-variant-numeric: tabular-nums; }
  button { background: #8ab4f8; color: #131314; border: none; border-radius: 10px; padding: 10px 16px; font-weight: 600; cursor: pointer; font-size: 14px; }
  button.sec { background: #2b2d31; color: #e8eaed; border: 1px solid #3c4043; }
  .uri { background: #131314; border: 1px solid #3c4043; border-radius: 8px; padding: 10px; font-family: ui-monospace, monospace; font-size: 12px; word-break: break-all; margin-top: 10px; color: #bdc1c6; }
  .stat { display: flex; justify-content: space-between; padding: 6px 0; border-bottom: 1px solid #2a2c30; font-size: 14px; }
  .stat:last-child { border-bottom: none; }
  .ok { color: #81c995; } .warn { color: #fdd663; }
</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <h1>AntigravityPad 电脑端配对与同步控制台</h1>
    <div class="sub">仅绑定本机回环地址 127.0.0.1（对外不可访问），所有桥接通信均使用 256-bit HMAC-SHA256 认证。</div>
  </div>
  <div class="grid">
    <div class="card">
      <div style="font-weight:600;margin-bottom:8px;">方式 A：6 位数字配对码（推荐）</div>
      <div class="sub">在平板 App 点击左下角胶囊 →「🔗 配对电脑」→ 输入下方配对码，无需查看 IP 或关闭防火墙。</div>
      <div id="pin" class="pin-box">${status.activePin || '------'}</div>
      <div id="pinExp" class="sub" style="margin-bottom:12px;">${status.activePin ? '配对码有效中' : '点击下方按钮生成临时配对码'}</div>
      <button onclick="startPin()">生成 6 位配对码 (5 分钟有效)</button>
    </div>
    <div class="card" style="text-align:center;">
      <div style="font-weight:600;margin-bottom:8px;">方式 B：扫码 / 配对链接</div>
      <div class="qr">${qrSvg}</div>
      <div class="uri" id="uri">${status.pairUri}</div>
      <div style="margin-top:10px;"><button class="sec" onclick="copyUri()">复制配对链接</button></div>
    </div>
  </div>
  <div class="card">
    <div style="font-weight:600;margin-bottom:8px;">实时连接与同步状态</div>
    <div class="stat"><span>电脑主机名</span><span id="s-pc">${status.pcName}</span></div>
    <div class="stat"><span>局域网 IP</span><span id="s-ips">${status.lanIps.join(', ') || '未检测到'}</span></div>
    <div class="stat"><span>已配对平板 IP</span><span id="s-pad" class="${status.pairedPadIp ? 'ok' : 'warn'}">${status.pairedPadIp || '尚未配对'}</span></div>
    <div class="stat"><span>Wi-Fi 反向连接池</span><span id="s-pool" class="${status.poolConnected ? 'ok' : 'warn'}">${status.poolConnected ? '已在线 (' + status.idleSockets + ' 条长连接)' : '等待平板上线'}</span></div>
    <div class="stat"><span>可同步桌面历史对话</span><span id="s-convs">${status.conversationCount} 条</span></div>
  </div>
</div>
<script>
async function startPin() {
  const res = await fetch('/api/pair/start', { method: 'POST' });
  const d = await res.json();
  updateUi(d);
}
function copyUri() {
  navigator.clipboard.writeText(document.getElementById('uri').textContent);
}
function updateUi(d) {
  if (!d) return;
  document.getElementById('pin').textContent = d.pin || d.activePin || '------';
  const exp = Number(d.pinExpiresAtMs || d.expiresAtMs || 0);
  const rem = exp > Date.now() ? Math.ceil((exp - Date.now()) / 1000) : 0;
  document.getElementById('pinExp').textContent = rem > 0 ? '有效期剩余 ' + rem + ' 秒' : '点击下方按钮生成临时配对码';
  if (d.pairedPadIp !== undefined) {
    const padEl = document.getElementById('s-pad');
    padEl.textContent = d.pairedPadIp || '尚未配对';
    padEl.className = d.pairedPadIp ? 'ok' : 'warn';
    const poolEl = document.getElementById('s-pool');
    poolEl.textContent = d.poolConnected ? '已在线 (' + d.idleSockets + ' 条长连接)' : '等待平板上线';
    poolEl.className = d.poolConnected ? 'ok' : 'warn';
    document.getElementById('s-convs').textContent = d.conversationCount + ' 条';
  }
}
setInterval(async () => {
  try {
    const r = await fetch('/api/status');
    updateUi(await r.json());
  } catch {}
}, 1500);
</script>
</body>
</html>`;
  }

  const portalServer = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/' && req.method === 'GET') {
      const snap = getPortalStatusSnapshot();
      const html = renderPortalHtml(snap);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(html, 'utf8'),
        'Cache-Control': 'no-store',
      });
      res.end(html);
      return;
    }
    if (u.pathname === '/api/status' && req.method === 'GET') {
      await getActiveHub(false);
      sendJson(res, 200, getPortalStatusSnapshot());
      return;
    }
    if (u.pathname === '/api/pair/start' && req.method === 'POST') {
      const session = startPinPairingSession();
      const snap = getPortalStatusSnapshot();
      sendJson(res, 200, {
        ok: true,
        pin: session.pin,
        expiresAtMs: session.expiresAtMs,
        pcName: snap.pcName,
        pairUri: snap.pairUri,
        lastPairedAtMs: snap.lastPairedAtMs,
      });
      return;
    }
    sendJson(res, 404, { ok: false, error: 'not found' });
  });

  portalServer.on('error', (err) => {
    console.warn(`[pc-bridge] Portal server warning (${PORTAL_PORT}):`, err.message);
  });
  portalServer.listen(PORTAL_PORT, '127.0.0.1', () => {
    console.log(`[pc-bridge] Local pairing portal: http://127.0.0.1:${PORTAL_PORT}`);
  });

  setInterval(() => {
    replenishPool();
  }, 3000);

  console.log(`[pc-bridge] Starting AntigravityPad PC Bridge (targetPad=${currentPadIp || 'auto-discover'}:${PAD_PORT})`);
  replenishPool();

  if (wantPair) {
    const sess = startPinPairingSession();
    const snap = getPortalStatusSnapshot();
    console.log('');
    console.log('=== AntigravityPad 电脑端配对 ===');
    console.log(`6位配对码: ${sess.pin} (5分钟有效)`);
    console.log(`配对链接 : ${snap.pairUri}`);
    console.log('');
    console.log(renderQrTerminal(snap.pairUri));
    console.log('');
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[pc-bridge] Fatal error:', err);
    process.exit(1);
  });
}
