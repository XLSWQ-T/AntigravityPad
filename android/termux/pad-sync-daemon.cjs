#!/data/data/com.termux/files/usr/bin/node
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { URL } = require('node:url');

const HOME_DIR = process.env.AGYPAD_TERMUX_HOME || process.env.HOME || os.homedir();
const SHARE_DIR = process.env.AGYPAD_SHARE_DIR || path.join(HOME_DIR, '.local', 'share', 'antigravity-pad');
const STATE_DIR = path.join(SHARE_DIR, 'sync-state');
const LAST_SYNC_PATH = path.join(STATE_DIR, 'last-sync.json');
const CLIENT_ROOT = process.env.AGYPAD_CLI_ROOT || path.join(HOME_DIR, '.gemini', 'antigravity-cli');

const SYNC_HOST = '127.0.0.1';
const SYNC_PORT = Number(process.env.AGYPAD_SYNC_PORT || 4404);
const PC_BRIDGE_PORT = Number(process.env.AGYPAD_PC_WEB_PORT || 4402);
const LAUNCHER_PORT = Number(process.env.AGYPAD_LAUNCHER_PORT || 4401);
const PROBE_INTERVAL_MS = 10 * 1000;
const PERIODIC_SYNC_MS = 45 * 1000;
const MIN_AUTO_GAP_MS = 3000;

function loadSyncStoreModule() {
  const candidates = [
    path.join(SHARE_DIR, 'sync-store.cjs'),
    path.join(__dirname, '..', '..', 'shared', 'sync-store.cjs'),
  ];
  for (const cand of candidates) {
    if (fs.existsSync(cand)) return require(cand);
  }
  throw new Error('Unable to locate shared sync-store.cjs');
}

const { createSyncStore } = loadSyncStoreModule();

const padSyncStore = createSyncStore({
  clientId: 'cli',
  clientRoot: CLIENT_ROOT,
  stateDir: STATE_DIR,
});

let pcOnline = false;
let inFlightSync = null;
let lastSyncFinishedMs = 0;
let lastSyncResult = loadLastSync();
let hubNeedsReload = Boolean(lastSyncResult?.hubNeedsReloadPending);

function loadLastSync() {
  try {
    return JSON.parse(fs.readFileSync(LAST_SYNC_PATH, 'utf8'));
  } catch {
    return null;
  }
}

function saveLastSync(result) {
  lastSyncResult = result;
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const tmp = `${LAST_SYNC_PATH}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, LAST_SYNC_PATH);
  } catch {
    // ignore
  }
}

function httpRequestJsonOnce({ port = PC_BRIDGE_PORT, method = 'GET', reqPath, bodyObj = null, timeoutMs = 15000, agent = false }) {
  return new Promise((resolve, reject) => {
    const payload = bodyObj != null ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;
    const headers = { Accept: 'application/json' };
    if (payload) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      headers['Content-Length'] = payload.length;
    }
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers,
        agent,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try {
            parsed = JSON.parse(raw || '{}');
          } catch {
            parsed = null;
          }
          resolve({ statusCode: res.statusCode || 0, data: parsed, raw });
        });
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Request timeout (${reqPath})`));
    });
    req.on('error', (err) => reject(err));
    if (payload) req.write(payload);
    req.end();
  });
}

async function httpRequestJson(opts) {
  try {
    return await httpRequestJsonOnce(opts);
  } catch (err) {
    if (opts.agent) {
      return await httpRequestJsonOnce({ ...opts, agent: false });
    }
    throw err;
  }
}

async function probePcPing() {
  try {
    const res = await httpRequestJsonOnce({
      port: PC_BRIDGE_PORT,
      method: 'GET',
      reqPath: '/__pad_bridge__/sync/ping',
      timeoutMs: 2500,
      agent: false,
    });
    return res.statusCode === 200 && Boolean(res.data?.ok);
  } catch {
    return false;
  }
}

async function notifyLauncherHubReloadIfIdle(padManifest) {
  const anyLocalRunning = (padManifest?.items || []).some((it) => it.isRunning);
  if (anyLocalRunning) return false;
  try {
    const res = await httpRequestJsonOnce({
      port: LAUNCHER_PORT,
      method: 'GET',
      reqPath: '/api/reload-hub-idle',
      timeoutMs: 18000,
      agent: false,
    });
    return Boolean(res.statusCode === 200 && res.data?.ok);
  } catch {
    return false;
  }
}

async function executeBidirectionalSync(reason) {
  const startedAtMs = Date.now();
  const batchAgent = new http.Agent({ keepAlive: true, maxSockets: 1, keepAliveMsecs: 15000 });
  const result = {
    ok: false,
    reason: String(reason || 'manual'),
    startedAtMs,
    finishedAtMs: startedAtMs,
    pcOnline: false,
    pulledCount: 0,
    pushedCount: 0,
    skippedCount: 0,
    errorCount: 0,
    errors: [],
    pcCount: 0,
    padCount: 0,
    hubNeedsReloadPending: hubNeedsReload,
  };

  try {
    const manifestRes = await httpRequestJson({
      method: 'GET',
      reqPath: '/__pad_bridge__/sync/manifest',
      timeoutMs: 30000,
      agent: batchAgent,
    });
    if (manifestRes.statusCode !== 200 || !manifestRes.data?.ok) {
      const msg = manifestRes.data?.error || `PC 未连接或桥接未就绪 (HTTP ${manifestRes.statusCode})`;
      result.error = msg;
      result.pcOnline = false;
      pcOnline = false;
      result.finishedAtMs = Date.now();
      saveLastSync(result);
      return result;
    }

    pcOnline = true;
    result.pcOnline = true;

    const pcItems = Array.isArray(manifestRes.data.items) ? manifestRes.data.items : [];
    const padManifest = padSyncStore.listManifest();
    const padItems = Array.isArray(padManifest.items) ? padManifest.items : [];

    result.pcCount = pcItems.length;
    result.padCount = padItems.length;

    const pcMap = new Map();
    for (const item of pcItems) pcMap.set(item.cid, item);
    const padMap = new Map();
    for (const item of padItems) padMap.set(item.cid, item);

    const toPull = [];
    const toPush = [];
    const allIds = new Set([...pcMap.keys(), ...padMap.keys()]);

    for (const cid of allIds) {
      const pc = pcMap.get(cid) || null;
      const pad = padMap.get(cid) || null;
      if (pc && !pad) {
        if (pc.stepCount > 0) toPull.push(cid);
        continue;
      }
      if (!pc && pad) {
        if (pad.stepCount > 0) toPush.push(cid);
        continue;
      }
      if (pc.stepCount > pad.stepCount) {
        if (!pad.isRunning) {
          toPull.push(cid);
        } else {
          result.skippedCount += 1;
        }
      } else if (pad.stepCount > pc.stepCount) {
        if (!pc.isRunning) {
          toPush.push(cid);
        } else {
          result.skippedCount += 1;
        }
      } else if (pc.title !== pad.title) {
        if (pc.lastModifiedMs > pad.lastModifiedMs + 2000 && !pad.isRunning) {
          toPull.push(cid);
        } else if (pad.lastModifiedMs > pc.lastModifiedMs + 2000 && !pc.isRunning) {
          toPush.push(cid);
        }
      }
    }

    toPull.sort((a, b) => (pcMap.get(b)?.lastModifiedMs || 0) - (pcMap.get(a)?.lastModifiedMs || 0));
    toPush.sort((a, b) => (padMap.get(b)?.lastModifiedMs || 0) - (padMap.get(a)?.lastModifiedMs || 0));

    for (const cid of toPull) {
      try {
        const expRes = await httpRequestJson({
          method: 'GET',
          reqPath: `/__pad_bridge__/sync/export?cid=${encodeURIComponent(cid)}`,
          timeoutMs: 60000,
          agent: batchAgent,
        });
        if (expRes.statusCode !== 200 || !expRes.data?.ok) {
          result.errorCount += 1;
          result.errors.push(`pull:${cid}:${expRes.data?.error || expRes.statusCode}`);
          continue;
        }
        const impRes = padSyncStore.importConversation(expRes.data);
        if (impRes.ok) {
          result.pulledCount += 1;
        } else if (impRes.skipped) {
          result.skippedCount += 1;
        } else {
          result.errorCount += 1;
          result.errors.push(`import_pad:${cid}:${impRes.error || 'unknown'}`);
        }
      } catch (err) {
        result.errorCount += 1;
        result.errors.push(`pull:${cid}:${err.message}`);
      }
    }

    for (const cid of toPush) {
      try {
        const bundle = padSyncStore.exportConversation(cid);
        if (!bundle.ok) {
          result.errorCount += 1;
          result.errors.push(`export_pad:${cid}:${bundle.error || 'unknown'}`);
          continue;
        }
        const pushRes = await httpRequestJson({
          method: 'POST',
          reqPath: '/__pad_bridge__/sync/import',
          bodyObj: bundle,
          timeoutMs: 60000,
          agent: batchAgent,
        });
        if (pushRes.statusCode === 200 && pushRes.data?.ok) {
          result.pushedCount += 1;
        } else if (pushRes.data?.skipped) {
          result.skippedCount += 1;
        } else {
          result.errorCount += 1;
          result.errors.push(`push:${cid}:${pushRes.data?.error || pushRes.statusCode}`);
        }
      } catch (err) {
        result.errorCount += 1;
        result.errors.push(`push:${cid}:${err.message}`);
      }
    }

    if (result.pulledCount > 0) {
      hubNeedsReload = true;
      const updatedManifest = padSyncStore.listManifest();
      result.padCount = Array.isArray(updatedManifest.items) ? updatedManifest.items.length : result.padCount;
    }

    const shouldReloadNow =
      hubNeedsReload && (result.reason === 'manual' || result.reason === 'enter_local');
    if (shouldReloadNow) {
      const currentManifest = padSyncStore.listManifest();
      const reloaded = await notifyLauncherHubReloadIfIdle(currentManifest);
      if (reloaded) {
        hubNeedsReload = false;
        result.hubReloaded = true;
      }
    }

    result.ok = true;
    result.hubNeedsReloadPending = hubNeedsReload;
    result.finishedAtMs = Date.now();
    lastSyncFinishedMs = result.finishedAtMs;
    saveLastSync(result);
    console.log(
      `[pad-sync] (${result.reason}) ok pc=${result.pcCount} pad=${result.padCount} pulled=${result.pulledCount} pushed=${result.pushedCount} skipped=${result.skippedCount} errors=${result.errorCount}`
    );
    return result;
  } catch (err) {
    result.error = err.message || 'sync_failed';
    result.hubNeedsReloadPending = hubNeedsReload;
    result.finishedAtMs = Date.now();
    saveLastSync(result);
    console.error(`[pad-sync] (${result.reason}) failed:`, result.error);
    return result;
  } finally {
    try {
      batchAgent.destroy();
    } catch {
      // ignore
    }
  }
}

function runBidirectionalSync(reason = 'manual', { force = true } = {}) {
  if (inFlightSync) return inFlightSync;
  if (!force && Date.now() - lastSyncFinishedMs < MIN_AUTO_GAP_MS && lastSyncResult?.ok) {
    return Promise.resolve({ ...lastSyncResult, coalesced: true });
  }
  const p = executeBidirectionalSync(reason).finally(() => {
    if (inFlightSync === p) inFlightSync = null;
  });
  inFlightSync = p;
  return p;
}

let probeBusy = false;
async function pollConnectionAndSync() {
  if (probeBusy || inFlightSync) return;
  probeBusy = true;
  try {
    const alive = await probePcPing();
    const justConnected = !pcOnline && alive;
    pcOnline = alive;
    if (!alive) return;
    if (justConnected) {
      await runBidirectionalSync('connect', { force: false });
    } else if (Date.now() - lastSyncFinishedMs >= PERIODIC_SYNC_MS) {
      await runBidirectionalSync('periodic', { force: false });
    }
  } finally {
    probeBusy = false;
  }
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

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', `http://${SYNC_HOST}:${SYNC_PORT}`);
  const reason = u.searchParams.get('reason') || 'manual';

  if (u.pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': 3 });
    res.end('ok\n');
    return;
  }

  if (u.pathname === '/api/status') {
    sendJson(res, 200, {
      ok: true,
      pcOnline,
      syncing: Boolean(inFlightSync),
      lastSync: lastSyncResult,
    });
    return;
  }

  if (u.pathname === '/api/trigger') {
    void runBidirectionalSync(reason, { force: false });
    sendJson(res, 200, { ok: true, queued: true, reason });
    return;
  }

  if (u.pathname === '/api/sync') {
    const resObj = await runBidirectionalSync(reason, { force: reason !== 'periodic' });
    sendJson(res, resObj.ok ? 200 : 503, resObj);
    return;
  }

  sendJson(res, 404, { ok: false, error: 'not found' });
});

server.listen(SYNC_PORT, SYNC_HOST, () => {
  console.log(`[pad-sync] Listening on http://${SYNC_HOST}:${SYNC_PORT}`);
  void pollConnectionAndSync();
  setInterval(() => {
    void pollConnectionAndSync();
  }, PROBE_INTERVAL_MS);
});
