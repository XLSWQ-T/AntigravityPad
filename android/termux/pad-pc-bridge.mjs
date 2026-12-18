#!/data/data/com.termux/files/usr/bin/node
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const HOME_DIR = process.env.AGYPAD_TERMUX_HOME || process.env.HOME || os.homedir();
const SHARE_DIR = process.env.AGYPAD_SHARE_DIR || join(HOME_DIR, '.local', 'share', 'antigravity-pad');
const CONFIG_PATH = process.env.AGYPAD_PAD_CONFIG || join(SHARE_DIR, 'pc_bridge.json');

function loadQrHelpers() {
  const candidates = [
    join(SHARE_DIR, 'qr-svg.cjs'),
    join(__dirname, '..', '..', 'shared', 'qr-svg.cjs'),
  ];
  for (const cand of candidates) {
    if (existsSync(cand)) return require(cand);
  }
  throw new Error('Missing shared module qr-svg.cjs');
}

const {
  createPadPairClaim,
  decryptPadPairDone,
  parsePairOfferPacket,
  parsePairingUri,
  verifyPairOfferPin,
} = loadQrHelpers();

let SECRET = '';
let pairedPcName = '';
let pairedPcIp = '';
let POOL_PORT = 4403;
let WEB_PORT = 4402;
let USB_PORT = 14402;
let SYNC_DAEMON_PORT = 4404;
let PAIR_CTRL_PORT = 4406;

const seenNonces = [];
const seenSet = new Set();
const idlePool = [];
let lastConnectTriggerMs = 0;
const recentOffers = new Map();

function loadConfig() {
  let cfg = {};
  try {
    if (existsSync(CONFIG_PATH)) {
      cfg = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
    }
  } catch {
    cfg = {};
  }
  SECRET = /^[0-9a-f]{64}$/i.test(String(cfg.secret || '')) ? String(cfg.secret).toLowerCase() : '';
  pairedPcName = String(cfg.pairedPcName || '');
  pairedPcIp = String(cfg.pairedPcIp || '');
  POOL_PORT = Number(cfg.poolPort || 4403);
  WEB_PORT = Number(cfg.webPort || 4402);
  USB_PORT = Number(cfg.usbPort || 14402);
  SYNC_DAEMON_PORT = Number(cfg.syncPort || 4404);
  PAIR_CTRL_PORT = Number(cfg.pairCtrlPort || 4406);
}

function savePairingConfig({ secretHex, pcIp = '', pcName = '', port = POOL_PORT }) {
  let existing = {};
  try {
    if (existsSync(CONFIG_PATH)) existing = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    existing = {};
  }
  const next = {
    ...existing,
    secret: secretHex,
    poolPort: Number(port || existing.poolPort || 4403),
    webPort: Number(existing.webPort || 4402),
    usbPort: Number(existing.usbPort || 14402),
    pairedPcIp: pcIp || existing.pairedPcIp || '',
    pairedPcName: pcName || existing.pairedPcName || 'PC',
    pairedAtMs: Date.now(),
  };
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  writeFileSync(CONFIG_PATH, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  loadConfig();

  seenNonces.length = 0;
  seenSet.clear();
  while (idlePool.length > 0) {
    const entry = idlePool.pop();
    try {
      entry?.sock?.destroy();
    } catch {
      // ignore
    }
  }
}

loadConfig();

function hmacHex(msg) {
  return crypto.createHmac('sha256', SECRET).update(msg).digest('hex');
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function recordNonce(nonce) {
  if (!nonce || seenSet.has(nonce)) return false;
  seenSet.add(nonce);
  seenNonces.push(nonce);
  if (seenNonces.length > 256) {
    seenSet.delete(seenNonces.shift());
  }
  return true;
}

function notifySyncOnConnect(reason) {
  const now = Date.now();
  if (now - lastConnectTriggerMs < 3000) return;
  lastConnectTriggerMs = now;
  const req = http.get(
    `http://127.0.0.1:${SYNC_DAEMON_PORT}/api/trigger?reason=${encodeURIComponent(reason)}`,
    (res) => {
      res.resume();
    }
  );
  req.setTimeout(1500, () => req.destroy());
  req.on('error', () => {});
}

function removePooled(entry) {
  const idx = idlePool.indexOf(entry);
  if (idx !== -1) idlePool.splice(idx, 1);
}

function pruneOldOffers() {
  const cutoff = Date.now() - 30000;
  for (const [id, entry] of recentOffers.entries()) {
    if (entry.receivedAtMs < cutoff) recentOffers.delete(id);
  }
}

// 1. UDP Discovery & Pair Offer Receiver on 0.0.0.0:4403
const udpServer = dgram.createSocket('udp4');
udpServer.on('message', (msg, rinfo) => {
  const text = msg.toString('utf8').trim();
  if (text.startsWith('AGY_PAIR_OFFER:')) {
    const parsed = parsePairOfferPacket(text);
    if (!parsed) return;
    pruneOldOffers();
    recentOffers.set(parsed.offerId, {
      ...parsed,
      rinfoAddress: rinfo.address,
      rinfoPort: rinfo.port,
      receivedAtMs: Date.now(),
    });
    return;
  }

  if (!SECRET) return;
  const parts = text.split(':');
  if (parts.length !== 3 || parts[0] !== 'AGY_DISCOVER') return;
  const [, nonce, sig] = parts;
  if (!nonce || nonce.length > 64) return;
  const expected = hmacHex(`discover:${nonce}`);
  if (!timingSafeHexEqual(sig, expected)) return;
  const reply = `AGY_PAD:${nonce}:${hmacHex(`pad:${nonce}`)}`;
  udpServer.send(Buffer.from(reply, 'utf8'), rinfo.port, rinfo.address);
});
udpServer.on('error', (err) => {
  console.error('[pad-pc-bridge] UDP error:', err.message);
});
udpServer.bind(POOL_PORT, '0.0.0.0', () => {
  console.log(`[pad-pc-bridge] UDP discovery listening on 0.0.0.0:${POOL_PORT}`);
});

// 2. Reverse TCP Pool Server on 0.0.0.0:4403
const poolServer = net.createServer((sock) => {
  sock.setNoDelay(true);
  sock.setKeepAlive(true, 15000);

  if (!SECRET) {
    sock.destroy();
    return;
  }

  let buf = Buffer.alloc(0);
  let authed = false;
  const entry = { sock, active: false };

  const timer = setTimeout(() => {
    if (!authed) sock.destroy();
  }, 5000);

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
    if (parts.length !== 3 || parts[0] !== 'AGY_POOL') {
      sock.destroy();
      return;
    }
    const [, nonce, sig] = parts;
    if (!SECRET || !timingSafeHexEqual(sig, hmacHex(`pool:${nonce}`)) || !recordNonce(nonce)) {
      sock.destroy();
      return;
    }

    authed = true;
    if (rest.length > 0) sock.unshift(rest);
    sock.write('OK\n', (err) => {
      if (err) {
        sock.destroy();
        return;
      }
      const wasEmpty = idlePool.length === 0;
      idlePool.push(entry);
      if (wasEmpty) {
        notifySyncOnConnect('wifi_pool_connect');
      }
    });
  };

  sock.on('data', onData);
  sock.on('error', () => {
    clearTimeout(timer);
    removePooled(entry);
  });
  sock.on('close', () => {
    clearTimeout(timer);
    removePooled(entry);
  });
});
poolServer.on('error', (err) => {
  console.error('[pad-pc-bridge] Pool TCP error:', err.message);
});
poolServer.listen(POOL_PORT, '0.0.0.0', () => {
  console.log(`[pad-pc-bridge] Reverse TCP pool listening on 0.0.0.0:${POOL_PORT}`);
});

function acquirePoolSocket() {
  while (idlePool.length > 0) {
    const entry = idlePool.pop();
    const s = entry?.sock;
    if (!s || s.destroyed || !s.writable) continue;
    entry.active = true;
    return s;
  }
  return null;
}

function connectUsbFallback() {
  if (!SECRET) return Promise.reject(new Error('Not paired'));
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port: USB_PORT });
    sock.setNoDelay(true);
    let done = false;
    let buf = Buffer.alloc(0);

    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      sock.destroy();
      reject(new Error('USB fallback timeout'));
    }, 1500);

    const fail = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      reject(err || new Error('USB fallback failed'));
    };

    sock.once('error', fail);
    sock.once('close', () => fail(new Error('USB closed')));
    sock.once('connect', () => {
      const nonce = crypto.randomBytes(12).toString('hex');
      const sig = hmacHex(`usb:${nonce}`);
      sock.write(`AGY_USB ${nonce} ${sig}\n`);
    });

    const onData = (chunk) => {
      if (done) return;
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > 128) {
        fail(new Error('Invalid USB handshake'));
        return;
      }
      const nl = buf.indexOf(0x0a);
      if (nl === -1) return;
      const line = buf.subarray(0, nl).toString('utf8').trim();
      const rest = buf.subarray(nl + 1);
      if (line !== 'OK') {
        fail(new Error('USB auth rejected'));
        return;
      }
      done = true;
      clearTimeout(timer);
      sock.removeListener('data', onData);
      sock.removeListener('error', fail);
      if (rest.length > 0) sock.unshift(rest);
      resolve(sock);
    };
    sock.on('data', onData);
  });
}

function pipeBidirectional(clientSock, upstreamSock) {
  clientSock.setNoDelay(true);
  upstreamSock.setNoDelay(true);

  const cleanup = () => {
    if (!clientSock.destroyed) clientSock.destroy();
    if (!upstreamSock.destroyed) upstreamSock.destroy();
  };

  clientSock.on('error', cleanup);
  upstreamSock.on('error', cleanup);
  clientSock.on('close', cleanup);
  upstreamSock.on('close', cleanup);

  clientSock.pipe(upstreamSock);
  upstreamSock.pipe(clientSock);
  clientSock.resume();
}

function sendUnavailable(clientSock) {
  if (!clientSock || clientSock.destroyed || !clientSock.writable || clientSock.writableEnded) {
    if (clientSock && !clientSock.destroyed) clientSock.destroy();
    return;
  }
  const msg = !SECRET
    ? '尚未配对电脑（请点击左下角胶囊 →「🔗 配对电脑」扫码或输入 6 位配对码）'
    : '未检测到电脑在线（请确认电脑端已开机并处于同一 Wi-Fi，或已连接 USB）';
  const body = JSON.stringify({ ok: false, unpaired: !SECRET, error: msg });
  const payload =
    'HTTP/1.1 503 Service Unavailable\r\n' +
    'Content-Type: application/json; charset=utf-8\r\n' +
    `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n` +
    'Cache-Control: no-store\r\n' +
    'Connection: close\r\n\r\n' +
    body;
  try {
    clientSock.end(payload);
  } catch {
    clientSock.destroy();
  }
}

// 3. Tablet Loopback Proxy on 127.0.0.1:4402
const webProxy = net.createServer(async (clientSock) => {
  clientSock.on('error', () => {});
  clientSock.pause();
  clientSock.setNoDelay(true);

  if (!SECRET) {
    sendUnavailable(clientSock);
    return;
  }

  const pooled = acquirePoolSocket();
  if (pooled) {
    pooled.write('GO\n', (err) => {
      if (!err && !clientSock.destroyed && clientSock.writable && !clientSock.writableEnded) {
        pipeBidirectional(clientSock, pooled);
        return;
      }
      if (!pooled.destroyed) pooled.destroy();
      connectUsbFallback()
        .then((usbSock) => {
          if (clientSock.destroyed || clientSock.writableEnded) {
            usbSock.destroy();
            return;
          }
          pipeBidirectional(clientSock, usbSock);
        })
        .catch(() => sendUnavailable(clientSock));
    });
    return;
  }

  try {
    const usbSock = await connectUsbFallback();
    if (clientSock.destroyed || clientSock.writableEnded) {
      usbSock.destroy();
      return;
    }
    pipeBidirectional(clientSock, usbSock);
  } catch {
    sendUnavailable(clientSock);
  }
});

webProxy.on('error', (err) => {
  console.error('[pad-pc-bridge] Web proxy error:', err.message);
});
webProxy.listen(WEB_PORT, '127.0.0.1', () => {
  console.log(`[pad-pc-bridge] Loopback proxy listening on 127.0.0.1:${WEB_PORT}`);
});

// 4. Local Pairing Control API on 127.0.0.1:4406
async function pairViaPin(pin) {
  const cleanPin = String(pin || '').trim();
  if (!/^\d{6}$/.test(cleanPin)) {
    return { ok: false, error: '请输入正确的 6 位数字配对码' };
  }

  let matchedOffer = null;
  const deadline = Date.now() + 4500;
  while (Date.now() < deadline) {
    pruneOldOffers();
    for (const offer of recentOffers.values()) {
      if (verifyPairOfferPin(offer, cleanPin)) {
        matchedOffer = offer;
        break;
      }
    }
    if (matchedOffer) break;
    await new Promise((r) => setTimeout(r, 250));
  }

  if (!matchedOffer) {
    return { ok: false, error: '未在局域网内找到匹配的配对码，请确认电脑端已点击生成配对码且处于同一 Wi-Fi' };
  }

  const claim = createPadPairClaim(matchedOffer, cleanPin);
  if (!claim) {
    return { ok: false, error: '配对校验生成失败' };
  }

  const secretHex = await new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.close(); } catch {}
      resolve(val);
    };
    const timer = setTimeout(() => finish(null), 2500);
    sock.on('error', () => finish(null));
    sock.on('message', (msg) => {
      const dec = decryptPadPairDone(msg.toString('utf8'), claim.offerId, claim.aesKey);
      if (dec) finish(dec);
    });
    sock.send(Buffer.from(claim.packet, 'utf8'), matchedOffer.rinfoPort, matchedOffer.rinfoAddress);
  });

  if (!secretHex) {
    return { ok: false, error: '配对码错误或电脑端未响应，请重新生成配对码后再试' };
  }

  savePairingConfig({
    secretHex,
    pcIp: matchedOffer.rinfoAddress,
    pcName: matchedOffer.pcName,
    port: POOL_PORT,
  });
  notifySyncOnConnect('paired');
  return { ok: true, pcName: pairedPcName, pcIp: pairedPcIp };
}

function pairViaUriOrParams(body) {
  let parsed = null;
  if (body?.uri) {
    parsed = parsePairingUri(body.uri);
  } else if (body?.secretHex && /^[0-9a-f]{64}$/i.test(String(body.secretHex))) {
    parsed = {
      ok: true,
      secretHex: String(body.secretHex).toLowerCase(),
      ip: String(body.pcIp || '').trim(),
      port: Number(body.port || POOL_PORT),
      pcName: String(body.pcName || 'PC').trim(),
    };
  }
  if (!parsed || !parsed.ok) {
    return { ok: false, error: `无效的配对链接 (${parsed?.error || 'invalid_input'})` };
  }

  savePairingConfig({
    secretHex: parsed.secretHex,
    pcIp: parsed.ip,
    pcName: parsed.pcName,
    port: parsed.port,
  });

  // Proactively ping PC discovery if IP was encoded in URI
  if (parsed.ip) {
    const pingSock = dgram.createSocket('udp4');
    const nonce = crypto.randomBytes(8).toString('hex');
    const reply = Buffer.from(`AGY_PAD:${nonce}:${hmacHex(`pad:${nonce}`)}`, 'utf8');
    pingSock.send(reply, POOL_PORT, parsed.ip, () => {
      try { pingSock.close(); } catch {}
    });
  }

  notifySyncOnConnect('paired');
  return { ok: true, pcName: pairedPcName, pcIp: pairedPcIp };
}

function readCtrlJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > 65536) {
        req.destroy();
        reject(new Error('Payload too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendCtrlJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

const pairCtrlServer = http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', `http://127.0.0.1:${PAIR_CTRL_PORT}`);
  if (u.pathname === '/status' && req.method === 'GET') {
    pruneOldOffers();
    sendCtrlJson(res, 200, {
      ok: true,
      paired: Boolean(SECRET),
      pairedPcName,
      pairedPcIp,
      poolSize: idlePool.length,
      recentOffersCount: recentOffers.size,
    });
    return;
  }
  if (u.pathname === '/pair-uri' && req.method === 'POST') {
    try {
      const body = await readCtrlJson(req);
      const out = pairViaUriOrParams(body);
      sendCtrlJson(res, out.ok ? 200 : 400, out);
    } catch (err) {
      sendCtrlJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }
  if (u.pathname === '/pair-pin' && req.method === 'POST') {
    try {
      const body = await readCtrlJson(req);
      const out = await pairViaPin(body?.pin);
      sendCtrlJson(res, out.ok ? 200 : 400, out);
    } catch (err) {
      sendCtrlJson(res, 500, { ok: false, error: err.message });
    }
    return;
  }
  sendCtrlJson(res, 404, { ok: false, error: 'not found' });
});

pairCtrlServer.on('error', (err) => {
  console.error('[pad-pc-bridge] Pair control error:', err.message);
});
pairCtrlServer.listen(PAIR_CTRL_PORT, '127.0.0.1', () => {
  console.log(`[pad-pc-bridge] Pairing control listening on 127.0.0.1:${PAIR_CTRL_PORT}`);
});
