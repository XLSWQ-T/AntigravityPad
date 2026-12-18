'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SQLITE_MIN_READY_BYTES = 4096;
const SQLITE_HEADER_BYTES = 100;
const SQLITE_WAL_HEADER_BYTES = 32;
const SQLITE_MAGIC_PREFIX = 'SQLite format 3\0';
const MAX_SUMMARY_BACKUPS = 5;
const BACKUP_THROTTLE_MS = 30 * 60 * 1000;
const PRESENCE_LOCK_ACTIVE_MS = 120 * 1000;
const MAX_BRAIN_FILE_BYTES = 4 * 1024 * 1024;
const MAX_BRAIN_TOTAL_BYTES = 12 * 1024 * 1024;
const SKIP_BRAIN_DIRS = new Set(['.system_generated', 'scratch', 'browser_sandbox']);
const COPY_DB_TABLES = [
  'trajectory_meta',
  'trajectory_metadata_blob',
  'steps',
  'gen_metadata',
  'executor_metadata',
  'parent_references',
  'battle_mode_infos',
];

const CLIENT_CONFIGS = {
  desktop: {
    id: 'desktop',
    appDataDir: 'antigravity',
    trajectorySourceNum: 1,
    defaultProjectId: 'outside-of-project',
  },
  cli: {
    id: 'cli',
    appDataDir: 'antigravity-cli',
    trajectorySourceNum: 17,
    defaultProjectId: 'default-cli-project',
  },
};

let sqliteResolved = false;
let sqliteDatabaseSyncCtor = null;

function getNodeSqliteDatabaseSync() {
  if (typeof globalThis.DatabaseSync === 'function') {
    return globalThis.DatabaseSync;
  }
  if (sqliteResolved) return sqliteDatabaseSyncCtor;
  sqliteResolved = true;
  if (typeof process === 'undefined' || typeof process.getBuiltinModule !== 'function') {
    return null;
  }
  const origEmitWarning = process.emitWarning;
  try {
    if (typeof origEmitWarning === 'function') {
      process.emitWarning = function filteredSqliteWarning(warning, ...rest) {
        const msg = typeof warning === 'string' ? warning : String(warning?.message || '');
        if (/SQLite is an experimental feature/i.test(msg)) return;
        return origEmitWarning.call(this, warning, ...rest);
      };
    }
    const mod = process.getBuiltinModule('node:sqlite');
    sqliteDatabaseSyncCtor = typeof mod?.DatabaseSync === 'function' ? mod.DatabaseSync : null;
  } catch {
    sqliteDatabaseSyncCtor = null;
  } finally {
    if (typeof origEmitWarning === 'function') {
      process.emitWarning = origEmitWarning;
    }
  }
  return sqliteDatabaseSyncCtor;
}

function isSqliteBusyError(err) {
  const msg = String(err?.message || err?.code || '');
  return /SQLITE_BUSY|database is locked/i.test(msg);
}

function isSqliteDbReadyForRead(dbPath) {
  if (!dbPath || typeof dbPath !== 'string') return false;
  let dbStat = null;
  try {
    dbStat = fs.statSync(dbPath, { throwIfNoEntry: false });
  } catch {
    return false;
  }
  if (!dbStat || Number(dbStat.size || 0) < SQLITE_MIN_READY_BYTES) return false;
  try {
    const journalStat = fs.statSync(`${dbPath}-journal`, { throwIfNoEntry: false });
    if (journalStat && Number(journalStat.size || 0) > 0) return false;
  } catch {
    // ignore
  }
  let fd = -1;
  try {
    fd = fs.openSync(dbPath, 'r');
    const header = Buffer.allocUnsafe(SQLITE_HEADER_BYTES);
    const n = fs.readSync(fd, header, 0, SQLITE_HEADER_BYTES, 0);
    if (n < SQLITE_HEADER_BYTES) return false;
    if (header.toString('latin1', 0, 16) !== SQLITE_MAGIC_PREFIX) return false;
    const writeVersion = header[18];
    const readVersion = header[19];
    const pageCount = header.readUInt32BE(28);
    const schemaCookie = header.readUInt32BE(40);
    if (writeVersion === 2 && readVersion === 2) {
      if (pageCount >= 2 && schemaCookie > 0) return true;
      const walStat = fs.statSync(`${dbPath}-wal`, { throwIfNoEntry: false });
      return Number(walStat?.size || 0) > SQLITE_WAL_HEADER_BYTES;
    }
    return pageCount >= 2 && schemaCookie > 0;
  } catch {
    return false;
  } finally {
    if (fd >= 0) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function computeSqliteWalSig(dbPath) {
  let dbStat = null;
  try {
    dbStat = fs.statSync(dbPath, { throwIfNoEntry: false });
  } catch {
    return { exists: false, mtimeMs: 0, sig: '' };
  }
  if (!dbStat) return { exists: false, mtimeMs: 0, sig: '' };
  let walStat = null;
  try {
    walStat = fs.statSync(`${dbPath}-wal`, { throwIfNoEntry: false });
  } catch {
    walStat = null;
  }
  const dbMtimeMs = Number(dbStat.mtimeMs || 0);
  const dbSize = Number(dbStat.size || 0);
  const walSize = Number(walStat?.size || 0);
  const walMtimeMs = walSize > 0 ? Number(walStat?.mtimeMs || 0) : 0;
  return {
    exists: true,
    mtimeMs: Math.max(dbMtimeMs, walMtimeMs),
    sig: `${Math.floor(dbMtimeMs)}:${dbSize}|${Math.floor(walMtimeMs)}:${walSize}`,
  };
}

function withReadOnlySqliteDb(dbPath, queryFn, { busyTimeoutMs = 1500, maxAttempts = 3 } = {}) {
  const DatabaseSync = getNodeSqliteDatabaseSync();
  if (!DatabaseSync) return null;
  if (!isSqliteDbReadyForRead(dbPath)) return null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let db = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
      } catch {
        // ignore
      }
      return queryFn(db);
    } catch (err) {
      if (attempt + 1 < maxAttempts && isSqliteBusyError(err)) {
        continue;
      }
      throw err;
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // ignore
        }
      }
    }
  }
  return null;
}

function withWritableSqliteDb(dbPath, fn, { busyTimeoutMs = 3000, maxAttempts = 3 } = {}) {
  const DatabaseSync = getNodeSqliteDatabaseSync();
  if (!DatabaseSync) {
    throw new Error('Built-in node:sqlite is unavailable');
  }
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let db = null;
    try {
      db = new DatabaseSync(dbPath);
      db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
      return fn(db);
    } catch (err) {
      if (attempt + 1 < maxAttempts && isSqliteBusyError(err)) {
        continue;
      }
      throw err;
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // ignore
        }
      }
    }
  }
  return undefined;
}

function normalizeSqliteIsoTime(value) {
  const raw = String(value || '').trim();
  if (!raw || raw.startsWith('0001-01-01') || raw.startsWith('1970-01-01 00:00:00')) return '';
  return raw.replace(/^(\d{4}-\d{2}-\d{2})\s+/, '$1T').replace(/\+00:00$/, 'Z');
}

function parseIsoMs(value) {
  const iso = normalizeSqliteIsoTime(value);
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function formatSqliteUtcTime(epochMs) {
  const ms = Number.isFinite(Number(epochMs)) && Number(epochMs) > 0 ? Number(epochMs) : Date.now();
  const date = new Date(ms);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return (
    `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}.` +
    `${pad(date.getUTCMilliseconds(), 3)}0000+00:00`
  );
}

function normalizeUuid(raw) {
  const str = String(raw || '').trim().toLowerCase();
  return SESSION_UUID_RE.test(str) ? str : '';
}

// ---------------------------------------------------------------------------
// Protobuf wire & prototext helpers
// ---------------------------------------------------------------------------

function toUint8Array(raw) {
  if (!raw) return null;
  if (raw instanceof Uint8Array) return raw;
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  return null;
}

function decodeUtf8Slice(buf, start, end) {
  if (start >= end) return '';
  return Buffer.from(buf.buffer, buf.byteOffset + start, end - start).toString('utf8');
}

function readProtoVarint(buf, state, limit = buf.length) {
  if (state.off >= limit) return 0n;
  const b0 = buf[state.off];
  if (b0 < 0x80) {
    state.off += 1;
    return BigInt(b0);
  }
  let result = 0n;
  let shift = 0n;
  for (let i = 0; i < 10 && state.off < limit; i += 1) {
    const byte = buf[state.off++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return BigInt.asUintN(64, result);
    shift += 7n;
  }
  while (state.off < limit && (buf[state.off++] & 0x80) !== 0) {
    // drain
  }
  return BigInt.asUintN(64, result);
}

function readProtoUint32(buf, state, limit = buf.length) {
  let result = 0;
  let shift = 0;
  while (state.off < limit) {
    const byte = buf[state.off++];
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return result >>> 0;
    shift += 7;
    if (shift >= 32) {
      while (state.off < limit && (buf[state.off++] & 0x80) !== 0) {
        // drain
      }
      break;
    }
  }
  return result >>> 0;
}

function readSubEnd(buf, state, limit = buf.length) {
  const len = readProtoUint32(buf, state, limit);
  return Math.min(limit, state.off + len);
}

function readProtoString(buf, state, limit = buf.length) {
  const end = readSubEnd(buf, state, limit);
  const str = decodeUtf8Slice(buf, state.off, end);
  state.off = end;
  return str;
}

function skipProtoField(buf, state, wireType, limit = buf.length) {
  if (wireType === 0) {
    readProtoVarint(buf, state, limit);
  } else if (wireType === 1) {
    state.off = Math.min(limit, state.off + 8);
  } else if (wireType === 2) {
    state.off = readSubEnd(buf, state, limit);
  } else if (wireType === 5) {
    state.off = Math.min(limit, state.off + 4);
  } else if (wireType === 3) {
    while (state.off < limit) {
      const innerTag = readProtoUint32(buf, state, limit);
      const innerWt = innerTag & 7;
      if (innerWt === 4) break;
      skipProtoField(buf, state, innerWt, limit);
    }
  } else if (wireType !== 4) {
    state.off = limit;
  }
}

function encodeProtoVarint(value) {
  let n = typeof value === 'bigint' ? value : BigInt(Math.trunc(Number(value) || 0));
  if (n < 0n) n = BigInt.asUintN(64, n);
  const bytes = [];
  do {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) b |= 0x80;
    bytes.push(b);
  } while (n > 0n);
  return Buffer.from(bytes);
}

function encodeProtoTag(fieldNumber, wireType) {
  return encodeProtoVarint((BigInt(fieldNumber) << 3n) | BigInt(wireType & 7));
}

function encodeProtoVarintField(fieldNumber, value) {
  return Buffer.concat([encodeProtoTag(fieldNumber, 0), encodeProtoVarint(value)]);
}

function encodeProtoBytesField(fieldNumber, payload) {
  const buf = payload instanceof Buffer ? payload : Buffer.from(payload || []);
  return Buffer.concat([encodeProtoTag(fieldNumber, 2), encodeProtoVarint(buf.length), buf]);
}

function encodeProtoStringField(fieldNumber, text) {
  return encodeProtoBytesField(fieldNumber, Buffer.from(String(text ?? ''), 'utf8'));
}

function encodeProtoTimestamp(epochMs) {
  const ms = Number(epochMs);
  if (!Number.isFinite(ms) || ms <= 0) return Buffer.alloc(0);
  const seconds = Math.floor(ms / 1000);
  const nanos = Math.floor((ms - seconds * 1000) * 1_000_000);
  const parts = [encodeProtoVarintField(1, seconds)];
  if (nanos > 0) parts.push(encodeProtoVarintField(2, nanos));
  return Buffer.concat(parts);
}

function splitProtoRawFields(raw) {
  const u8 = toUint8Array(raw);
  if (!u8 || u8.byteLength === 0) return [];
  const buf = Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);
  const state = { off: 0 };
  const limit = buf.length;
  const fields = [];
  while (state.off < limit) {
    const start = state.off;
    const tag = Number(BigInt.asUintN(32, readProtoVarint(buf, state, limit)));
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 0) break;
    let payloadStart = state.off;
    let payloadEnd = state.off;
    if (wt === 0) {
      readProtoVarint(buf, state, limit);
      payloadEnd = state.off;
    } else if (wt === 1) {
      state.off = Math.min(limit, state.off + 8);
      payloadEnd = state.off;
    } else if (wt === 5) {
      state.off = Math.min(limit, state.off + 4);
      payloadEnd = state.off;
    } else if (wt === 2) {
      const end = readSubEnd(buf, state, limit);
      payloadStart = state.off;
      state.off = end;
      payloadEnd = end;
    } else if (wt === 3) {
      skipProtoField(buf, state, 3, limit);
      payloadEnd = state.off;
    } else {
      break;
    }
    fields.push({
      fn,
      wt,
      raw: buf.subarray(start, state.off),
      payload: buf.subarray(payloadStart, payloadEnd),
    });
  }
  return fields;
}

function patchProtoMessageFields(raw, replacements) {
  const fields = splitProtoRawFields(raw);
  const handled = new Set();
  const out = [];
  for (const field of fields) {
    if (replacements.has(field.fn)) {
      if (!handled.has(field.fn)) {
        handled.add(field.fn);
        const rep = replacements.get(field.fn);
        if (rep && rep.length > 0) out.push(Buffer.from(rep));
      }
    } else {
      out.push(field.raw);
    }
  }
  for (const [fn, rep] of replacements.entries()) {
    if (!handled.has(fn) && rep && rep.length > 0) {
      out.push(Buffer.from(rep));
    }
  }
  return Buffer.concat(out);
}

function unescapePbtxtString(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  if (!raw.includes('\\')) return raw;
  const bytes = [];
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== '\\' || i + 1 >= raw.length) {
      for (const b of Buffer.from(ch, 'utf8')) bytes.push(b);
      continue;
    }
    const next = raw[++i];
    if (next >= '0' && next <= '7') {
      let oct = next;
      if (i + 1 < raw.length && raw[i + 1] >= '0' && raw[i + 1] <= '7') oct += raw[++i];
      if (i + 1 < raw.length && raw[i + 1] >= '0' && raw[i + 1] <= '7') oct += raw[++i];
      bytes.push(parseInt(oct, 8) & 0xff);
    } else if ((next === 'x' || next === 'X') && i + 2 < raw.length && /^[0-9a-fA-F]{2}$/.test(raw.slice(i + 1, i + 3))) {
      bytes.push(parseInt(raw.slice(i + 1, i + 3), 16));
      i += 2;
    } else if (next === 'u' && i + 4 < raw.length && /^[0-9a-fA-F]{4}$/.test(raw.slice(i + 1, i + 5))) {
      for (const b of Buffer.from(String.fromCharCode(parseInt(raw.slice(i + 1, i + 5), 16)), 'utf8')) bytes.push(b);
      i += 4;
    } else if (next === 'n') {
      bytes.push(0x0a);
    } else if (next === 'r') {
      bytes.push(0x0d);
    } else if (next === 't') {
      bytes.push(0x09);
    } else {
      for (const b of Buffer.from(next, 'utf8')) bytes.push(b);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function escapePbtxtString(text) {
  return String(text || '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

function parseAnnotationPbtxtTitle(rawText) {
  if (typeof rawText !== 'string' || !rawText) return '';
  const dq = rawText.match(/(?:^|\r?\n)\s*title\s*:\s*"((?:\\.|[^"\\])*)"/);
  if (dq) return unescapePbtxtString(dq[1]).trim();
  const sq = rawText.match(/(?:^|\r?\n)\s*title\s*:\s*'((?:\\.|[^'\\])*)'/);
  if (sq) return unescapePbtxtString(sq[1]).trim();
  return '';
}

function extractShortPromptTitle(rawText, maxChars = 72) {
  if (typeof rawText !== 'string' || !rawText.trim()) return '';
  const withoutSummary = rawText
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, '')
    .replace(/<(USER_SETTINGS_CHANGE|SYSTEM_CONTEXT|SYSTEM_REMINDER)>[\s\S]*?<\/\1>/gi, '')
    .replace(/(?:(?:^|\r?\n)+The following is a <SYSTEM_MESSAGE> not actually sent by the user\.[^\n]*\r?\n+)?<SYSTEM_MESSAGE>[\s\S]*$/i, '');
  const reqMatches = [...withoutSummary.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi)];
  const target =
    reqMatches.length > 0
      ? reqMatches[reqMatches.length - 1][1]
      : withoutSummary
          .replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, '')
          .replace(/<(USER_SETTINGS_CHANGE|SYSTEM_CONTEXT|SYSTEM_REMINDER)>[\s\S]*$/i, '');
  const body = String(target || '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, '')
    .replace(/<(USER_SETTINGS_CHANGE|SYSTEM_CONTEXT|SYSTEM_REMINDER)>[\s\S]*$/i, '');
  const candidate = body.replace(/\s+/g, ' ').trim();
  if (!candidate) return '';
  return candidate.length <= maxChars ? candidate : `${candidate.slice(0, maxChars - 1).trimEnd()}…`;
}

// ---------------------------------------------------------------------------
// Workspace URI & metadata inspection helpers
// ---------------------------------------------------------------------------

function parseWorkspaceUrisColumn(rawVal) {
  const str = String(rawVal || '').trim();
  if (!str) return [];
  if (str.startsWith('[')) {
    try {
      const parsed = JSON.parse(str);
      if (Array.isArray(parsed)) {
        return parsed.map((item) => String(item || '').trim()).filter(Boolean);
      }
    } catch {
      // fall back
    }
  }
  return [str];
}

function toRawWorkspaceFileUri(rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw) return '';
  if (/^file:\/\//i.test(raw)) {
    let body = raw.replace(/^file:\/\/\/?/i, '');
    try {
      body = decodeURIComponent(body);
    } catch {
      body = body.replace(/%3A/gi, ':');
    }
    body = body.replace(/\\/g, '/').replace(/^\/+/, '');
    if (/^[a-zA-Z]:\//.test(body)) return `file:///${body}`;
    return `file:///${body}`;
  }
  const normalized = raw.replace(/\\/g, '/');
  if (/^[a-zA-Z]:\//.test(normalized)) return `file:///${normalized}`;
  if (normalized.startsWith('/')) return `file://${normalized}`;
  return `file:///${normalized}`;
}

function toDesktopEncodedWorkspaceUri(rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw) return '';
  if (/^file:\/\/\/[a-z]%3A\//i.test(raw)) {
    return raw.replace(/^file:\/\/\/([a-zA-Z])%3A\//i, (_, d) => `file:///${d.toLowerCase()}%3A/`);
  }
  const unencoded = toRawWorkspaceFileUri(raw);
  const body = unencoded.replace(/^file:\/\/\//i, '');
  const winMatch = body.match(/^([a-zA-Z]):(.*)$/);
  if (winMatch) {
    const drive = winMatch[1].toLowerCase();
    const rest = winMatch[2]
      .split('/')
      .map((seg) => (seg ? encodeURIComponent(seg) : ''))
      .join('/');
    return `file:///${drive}%3A${rest}`;
  }
  const encodedPath = body
    .split('/')
    .map((seg) => (seg ? encodeURIComponent(seg) : ''))
    .join('/');
  return `file:///${encodedPath}`;
}

function isWindowsWorkspaceUri(uri) {
  const raw = String(uri || '').trim();
  if (!raw) return false;
  return (
    /^file:\/\/\/[a-z](?:%3A|:)\//i.test(raw) ||
    /^[a-z]:[\\/]/i.test(raw)
  );
}

function isAndroidLocalWorkspaceUri(uri) {
  const raw = toRawWorkspaceFileUri(uri);
  if (!raw || isWindowsWorkspaceUri(raw)) return false;
  return /^file:\/\/\/?(?:data|sdcard|storage|mnt)\//i.test(raw);
}

function decodeMetaBlobLight(rawBlob) {
  const fields = splitProtoRawFields(rawBlob);
  let workspaceUri = '';
  let projectId = '';
  let parentConversationId = '';
  let rootConversationId = '';
  let nestingDepth = 0;
  let hasSubagentSpec = false;
  let createdMs = 0;
  for (const field of fields) {
    if (field.fn === 7 && field.wt === 2 && !workspaceUri) {
      workspaceUri = field.payload.toString('utf8').trim();
    } else if (field.fn === 1 && field.wt === 2 && !workspaceUri) {
      const wsFields = splitProtoRawFields(field.payload);
      const fn1 = wsFields.find((item) => item.fn === 1 && item.wt === 2);
      if (fn1) workspaceUri = fn1.payload.toString('utf8').trim();
    } else if (field.fn === 18 && field.wt === 2) {
      projectId = field.payload.toString('utf8').trim();
    } else if (field.fn === 5 && field.wt === 2) {
      parentConversationId = field.payload.toString('utf8').trim().toLowerCase();
    } else if (field.fn === 6 && field.wt === 2) {
      rootConversationId = field.payload.toString('utf8').trim().toLowerCase();
    } else if (field.fn === 8 && field.wt === 2 && field.payload.length > 0) {
      const specFields = splitProtoRawFields(field.payload);
      if (
        specFields.some(
          (sf) =>
            (sf.fn === 1 || sf.fn === 2) &&
            sf.wt === 2 &&
            sf.payload.toString('utf8').trim().length > 0
        )
      ) {
        hasSubagentSpec = true;
      }
    } else if (field.fn === 17 && field.wt === 0) {
      const st = { off: 0 };
      const depth = Number(BigInt.asIntN(32, readProtoVarint(field.payload, st, field.payload.length)));
      if (Number.isFinite(depth) && depth > 0) nestingDepth = depth;
    } else if (field.fn === 2 && field.wt === 2 && !createdMs) {
      const tsFields = splitProtoRawFields(field.payload);
      const secField = tsFields.find((item) => item.fn === 1 && item.wt === 0);
      if (secField) {
        const st = { off: 0 };
        const sec = Number(BigInt.asIntN(64, readProtoVarint(secField.payload, st, secField.payload.length)));
        if (Number.isFinite(sec) && sec > 0) createdMs = sec * 1000;
      }
    }
  }
  return {
    workspaceUri,
    projectId,
    parentConversationId,
    rootConversationId,
    nestingDepth,
    hasSubagentSpec,
    createdMs,
  };
}

function decodeUserPromptFromStepPayload(rawBlob) {
  const buf = toUint8Array(rawBlob);
  if (!buf || buf.byteLength === 0) return '';
  const state = { off: 0 };
  const end = buf.byteLength;
  while (state.off < end) {
    const tag = Number(BigInt.asUintN(32, readProtoVarint(buf, state, end)));
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 19 && wt === 2) {
      const uiEnd = readSubEnd(buf, state, end);
      let query = '';
      let userResponse = '';
      const items = [];
      while (state.off < uiEnd) {
        const uTag = Number(BigInt.asUintN(32, readProtoVarint(buf, state, uiEnd)));
        const uFn = uTag >>> 3;
        const uWt = uTag & 7;
        if (uFn === 1 && uWt === 2) {
          query = readProtoString(buf, state, uiEnd);
        } else if (uFn === 2 && uWt === 2) {
          userResponse = readProtoString(buf, state, uiEnd);
        } else if (uFn === 3 && uWt === 2) {
          const itEnd = readSubEnd(buf, state, uiEnd);
          while (state.off < itEnd) {
            const iTag = Number(BigInt.asUintN(32, readProtoVarint(buf, state, itEnd)));
            if ((iTag >>> 3) === 1 && (iTag & 7) === 2) {
              const txt = readProtoString(buf, state, itEnd);
              if (txt) items.push(txt);
            } else {
              skipProtoField(buf, state, iTag & 7, itEnd);
            }
          }
          state.off = itEnd;
        } else {
          skipProtoField(buf, state, uWt, uiEnd);
        }
      }
      state.off = uiEnd;
      const merged = userResponse || items.join(' ') || query;
      if (merged) return extractShortPromptTitle(merged);
    } else {
      skipProtoField(buf, state, wt, end);
    }
  }
  return '';
}

function isSummarySubagent(summary) {
  if (!summary || typeof summary !== 'object') return false;
  const sqlDepth = Math.max(0, Number(summary.nesting_depth || 0));
  const sourceStr = String(summary.source || '').trim();
  let trajectoryType = 0;
  let sourceNum = 0;
  let metaDepth = 0;
  let hasSubagentSpec = false;

  if (summary.raw_summary) {
    for (const f of splitProtoRawFields(summary.raw_summary)) {
      if (f.fn === 22 && f.wt === 0) {
        trajectoryType = Number(BigInt.asUintN(32, readProtoVarint(f.payload, { off: 0 }, f.payload.length)));
      } else if (f.fn === 20 && f.wt === 0) {
        sourceNum = Number(BigInt.asUintN(32, readProtoVarint(f.payload, { off: 0 }, f.payload.length)));
      } else if (f.fn === 17 && f.wt === 2) {
        const meta = decodeMetaBlobLight(f.payload);
        metaDepth = Math.max(metaDepth, Number(meta.nestingDepth || 0));
        if (meta.hasSubagentSpec) hasSubagentSpec = true;
      }
    }
  }

  return Boolean(
    Math.max(sqlDepth, metaDepth) > 0 ||
      sourceStr === 'CORTEX_TRAJECTORY_SOURCE_SUBAGENT' ||
      trajectoryType === 22 ||
      sourceNum === 16 ||
      hasSubagentSpec
  );
}

function isDbLightSubagent(dbLight) {
  if (!dbLight) return false;
  return Boolean(
    dbLight.trajectoryType === 22 ||
      dbLight.sourceNum === 16 ||
      Number(dbLight.nestingDepth || 0) > 0 ||
      dbLight.hasSubagentSpec
  );
}

function buildWorkspaceSubmessage(rawUri, targetClientId) {
  if (!rawUri) return Buffer.alloc(0);
  if (targetClientId === 'cli') {
    return Buffer.concat([encodeProtoStringField(1, rawUri), encodeProtoStringField(3, '')]);
  }
  return Buffer.concat([encodeProtoStringField(1, rawUri), encodeProtoStringField(2, rawUri)]);
}

function buildSummaryMetaBlob(sourceMetaBlob, { cid, targetClientId, targetProjectId, rawUri, encodedUri }) {
  const wsBytes = buildWorkspaceSubmessage(rawUri, targetClientId);
  const primaryUri = targetClientId === 'cli' ? rawUri : encodedUri;
  const replacements = new Map([
    [1, wsBytes.length > 0 ? encodeProtoBytesField(1, wsBytes) : null],
    [6, encodeProtoStringField(6, cid)],
    [7, primaryUri ? encodeProtoStringField(7, primaryUri) : null],
    [15, null],
    [18, encodeProtoStringField(18, targetProjectId)],
  ]);
  if (sourceMetaBlob && sourceMetaBlob.byteLength > 0) {
    return patchProtoMessageFields(sourceMetaBlob, replacements);
  }
  const parts = [];
  if (wsBytes.length > 0) parts.push(encodeProtoBytesField(1, wsBytes));
  parts.push(encodeProtoStringField(6, cid));
  if (primaryUri) parts.push(encodeProtoStringField(7, primaryUri));
  parts.push(encodeProtoStringField(18, targetProjectId));
  return Buffer.concat(parts);
}

function buildPatchedRawSummary({
  sourceRawSummary,
  sourceMetaBlob,
  cid,
  tid,
  title,
  stepCount,
  lastModifiedMs,
  createdMs,
  lastUserInputMs,
  lastUserInputStepIndex,
  trajectoryType,
  targetClientId,
  targetProjectId,
  rawUri,
  encodedUri,
}) {
  const wsBytes = buildWorkspaceSubmessage(rawUri, targetClientId);
  const modTsBytes = encodeProtoTimestamp(lastModifiedMs);
  const annSub = Buffer.concat([
    encodeProtoStringField(1, title),
    ...(targetClientId === 'desktop' ? [encodeProtoBytesField(7, modTsBytes)] : []),
  ]);

  if (sourceRawSummary && sourceRawSummary.byteLength > 0) {
    const rawFields = splitProtoRawFields(sourceRawSummary);
    const fn17 = rawFields.find((f) => f.fn === 17 && f.wt === 2);
    const patchedFn17 = buildSummaryMetaBlob(fn17?.payload || sourceMetaBlob, {
      cid,
      targetClientId,
      targetProjectId,
      rawUri,
      encodedUri,
    });
    return patchProtoMessageFields(
      sourceRawSummary,
      new Map([
        [1, encodeProtoStringField(1, title)],
        [2, encodeProtoVarintField(2, stepCount)],
        [3, encodeProtoBytesField(3, modTsBytes)],
        [4, encodeProtoStringField(4, tid)],
        [5, encodeProtoVarintField(5, 1)],
        [9, wsBytes.length > 0 ? encodeProtoBytesField(9, wsBytes) : null],
        [15, encodeProtoBytesField(15, annSub)],
        [17, encodeProtoBytesField(17, patchedFn17)],
        [20, null],
        [21, null],
        [23, null],
        [26, null],
      ])
    );
  }

  const createdTsBytes = encodeProtoTimestamp(createdMs || lastModifiedMs);
  const lastUiTsBytes = encodeProtoTimestamp(lastUserInputMs || lastModifiedMs);
  const synthMeta = buildSummaryMetaBlob(sourceMetaBlob, {
    cid,
    targetClientId,
    targetProjectId,
    rawUri,
    encodedUri,
  });
  const parts = [
    encodeProtoStringField(1, title),
    encodeProtoVarintField(2, stepCount),
    encodeProtoBytesField(3, modTsBytes),
    encodeProtoStringField(4, tid),
    encodeProtoVarintField(5, 1),
    encodeProtoBytesField(7, createdTsBytes),
  ];
  if (wsBytes.length > 0) parts.push(encodeProtoBytesField(9, wsBytes));
  parts.push(
    encodeProtoBytesField(10, lastUiTsBytes),
    encodeProtoBytesField(15, annSub),
    ...(lastUserInputStepIndex >= 0 ? [encodeProtoVarintField(16, lastUserInputStepIndex)] : []),
    encodeProtoBytesField(17, synthMeta),
    encodeProtoVarintField(22, trajectoryType || 4),
    encodeProtoVarintField(28, 4)
  );
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------------------
// File system & path safety helpers
// ---------------------------------------------------------------------------

function resolveSafeSubpath(rootDir, relSegments) {
  const absRoot = path.resolve(rootDir);
  let cur = absRoot;
  for (const seg of relSegments) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) {
      return '';
    }
    cur = path.join(cur, seg);
    if (cur !== absRoot && !cur.startsWith(absRoot + path.sep)) {
      return '';
    }
  }
  return cur;
}

function collectBrainArtifacts(clientRoot, cid) {
  const brainDir = resolveSafeSubpath(clientRoot, ['brain', cid]);
  if (!brainDir) return [];
  let st;
  try {
    st = fs.lstatSync(brainDir);
  } catch {
    return [];
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return [];

  const results = [];
  let totalBytes = 0;

  function walk(absDir, relPrefix) {
    let entries = [];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const name = ent.name;
      if (!name || name.startsWith('.') || SKIP_BRAIN_DIRS.has(name)) continue;
      if (ent.isSymbolicLink()) continue;
      const absChild = path.join(absDir, name);
      const relChild = relPrefix ? `${relPrefix}/${name}` : name;
      let childStat;
      try {
        childStat = fs.lstatSync(absChild);
      } catch {
        continue;
      }
      if (childStat.isSymbolicLink()) continue;
      if (childStat.isDirectory()) {
        walk(absChild, relChild);
      } else if (childStat.isFile()) {
        if (childStat.size > MAX_BRAIN_FILE_BYTES) continue;
        if (totalBytes + childStat.size > MAX_BRAIN_TOTAL_BYTES) continue;
        try {
          const data = fs.readFileSync(absChild);
          totalBytes += data.length;
          results.push({
            relPath: relChild,
            dataBase64: data.toString('base64'),
          });
        } catch {
          // ignore
        }
      }
    }
  }

  walk(brainDir, '');
  return results;
}

function writeBrainArtifacts(clientRoot, cid, brainFiles) {
  if (!Array.isArray(brainFiles) || brainFiles.length === 0) return;
  const brainRoot = resolveSafeSubpath(clientRoot, ['brain', cid]);
  if (!brainRoot) return;
  fs.mkdirSync(brainRoot, { recursive: true });
  for (const item of brainFiles) {
    const rel = String(item?.relPath || '').replace(/\\/g, '/');
    if (!rel || typeof item?.dataBase64 !== 'string') continue;
    const segs = rel.split('/').filter(Boolean);
    if (segs.length === 0) continue;
    if (segs.some((s) => s.startsWith('.') || SKIP_BRAIN_DIRS.has(s) || s === '..')) continue;
    const targetPath = resolveSafeSubpath(brainRoot, segs);
    if (!targetPath) continue;
    try {
      const buf = Buffer.from(item.dataBase64, 'base64');
      if (buf.length > MAX_BRAIN_FILE_BYTES) continue;
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, buf);
    } catch {
      // ignore single file failure
    }
  }
}

function unlinkIfExists(filePath) {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // ignore
  }
}

function ensureSummaryDbSchema(sumDbPath) {
  if (fs.existsSync(sumDbPath)) return;
  withWritableSqliteDb(sumDbPath, (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_summaries (
        conversation_id text PRIMARY KEY,
        title text NOT NULL DEFAULT "",
        preview text NOT NULL DEFAULT "",
        step_count integer NOT NULL DEFAULT 0,
        last_modified_time datetime NOT NULL,
        workspace_uris text NOT NULL,
        status text NOT NULL DEFAULT "",
        source text NOT NULL DEFAULT "",
        project_id text NOT NULL DEFAULT "",
        agent_name text NOT NULL DEFAULT "",
        parent_conversation_id text NOT NULL DEFAULT "",
        nesting_depth integer NOT NULL DEFAULT 0,
        battle_id text NOT NULL DEFAULT "",
        winning_conversation_id text NOT NULL DEFAULT "",
        not_fully_idle numeric NOT NULL DEFAULT false,
        killed numeric NOT NULL DEFAULT false,
        last_user_input_time datetime NOT NULL,
        last_user_input_step_index integer NOT NULL DEFAULT -1,
        app_data_dir text NOT NULL DEFAULT "",
        raw_summary blob,
        group_id text NOT NULL DEFAULT ""
      );
      CREATE INDEX IF NOT EXISTS idx_conversation_summaries_last_user_input_time ON conversation_summaries(last_user_input_time);
      CREATE INDEX IF NOT EXISTS idx_conversation_summaries_last_modified_time ON conversation_summaries(last_modified_time);
    `);
  });
}

// ---------------------------------------------------------------------------
// Sync Store factory
// ---------------------------------------------------------------------------

function createSyncStore({ clientId, clientRoot, stateDir }) {
  const clientDef = CLIENT_CONFIGS[clientId];
  if (!clientDef) {
    throw new Error(`Unsupported sync clientId: ${clientId}`);
  }
  const absRoot = path.resolve(clientRoot);
  const absStateDir = path.resolve(stateDir);
  const tmpDir = path.join(absStateDir, 'tmp');
  const backupDir = path.join(absStateDir, 'backups');
  const originsPath = path.join(absStateDir, 'sync-origins.json');
  const inspectCache = new Map();
  let lastBackupAtMs = 0;

  fs.mkdirSync(absStateDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  function readOriginsMap() {
    try {
      const raw = JSON.parse(fs.readFileSync(originsPath, 'utf8'));
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch {
      return {};
    }
  }

  function writeOriginsMap(mapObj) {
    const tmp = `${originsPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(mapObj, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, originsPath);
  }

  function saveOriginRecord(cid, record) {
    if (!cid || !record) return;
    const all = readOriginsMap();
    const prev = all[cid] && typeof all[cid] === 'object' ? all[cid] : {};
    const next = {
      pcProjectId: record.pcProjectId || prev.pcProjectId || '',
      pcWorkspaceUri: record.pcWorkspaceUri || prev.pcWorkspaceUri || '',
    };
    if (next.pcProjectId === prev.pcProjectId && next.pcWorkspaceUri === prev.pcWorkspaceUri) {
      return;
    }
    all[cid] = next;
    try {
      writeOriginsMap(all);
    } catch {
      // ignore
    }
  }

  function readSummaryMap() {
    const sumDbPath = path.join(absRoot, 'conversation_summaries.db');
    const map = new Map();
    if (!fs.existsSync(sumDbPath)) return map;
    try {
      withReadOnlySqliteDb(sumDbPath, (db) => {
        const rows = db
          .prepare(
            `SELECT
               conversation_id,
               title,
               preview,
               step_count,
               last_modified_time,
               workspace_uris,
               status,
               source,
               project_id,
               agent_name,
               parent_conversation_id,
               nesting_depth,
               not_fully_idle,
               killed,
               last_user_input_time,
               last_user_input_step_index,
               app_data_dir,
               raw_summary,
               group_id
             FROM conversation_summaries`
          )
          .all();
        for (const row of rows || []) {
          const cid = normalizeUuid(row?.conversation_id);
          if (!cid) continue;
          const rowDir = String(row?.app_data_dir || '').trim().toLowerCase();
          const isNative = !rowDir || rowDir === clientDef.appDataDir;
          const prev = map.get(cid);
          if (!prev || (isNative && !prev._isNative)) {
            map.set(cid, { ...row, _isNative: isNative });
          }
        }
      });
    } catch {
      // ignore
    }
    return map;
  }

  function inspectConversationDbCached(dbPath, cid, needPromptTitle = false) {
    const sigInfo = computeSqliteWalSig(dbPath);
    if (!sigInfo.exists) return null;
    const cached = inspectCache.get(cid);
    if (cached && cached.sig === sigInfo.sig && (!needPromptTitle || cached.firstPromptTitle)) {
      return { ...cached, walSig: sigInfo };
    }
    try {
      const inspected = withReadOnlySqliteDb(dbPath, (db) => {
        let trajectoryId = '';
        let trajectoryType = 0;
        let sourceNum = 0;
        try {
          const metaRow = db
            .prepare('SELECT trajectory_id, trajectory_type, source FROM trajectory_meta LIMIT 1')
            .get();
          trajectoryId = normalizeUuid(metaRow?.trajectory_id) || '';
          trajectoryType = Number(metaRow?.trajectory_type || 0);
          sourceNum = Number(metaRow?.source || 0);
        } catch {
          // ignore
        }

        let stepCount = 0;
        let lastUserInputStepIndex = -1;
        let firstPromptTitle = '';
        try {
          const cntRow = db.prepare('SELECT count(*) AS cnt FROM steps').get();
          stepCount = Math.max(0, Number(cntRow?.cnt || 0));
          const lastUiRow = db.prepare('SELECT max(idx) AS max_idx FROM steps WHERE step_type = 14').get();
          if (lastUiRow && lastUiRow.max_idx != null) {
            lastUserInputStepIndex = Number(lastUiRow.max_idx);
          }
          if (needPromptTitle && stepCount > 0) {
            const uiRows = db
              .prepare('SELECT step_payload FROM steps WHERE step_type = 14 ORDER BY idx ASC LIMIT 3')
              .all();
            for (const r of uiRows || []) {
              if (!r?.step_payload) continue;
              const t = decodeUserPromptFromStepPayload(r.step_payload);
              if (t) {
                firstPromptTitle = t;
                break;
              }
            }
          }
        } catch {
          // ignore
        }

        let metaBlobInfo = {
          workspaceUri: '',
          projectId: '',
          parentConversationId: '',
          rootConversationId: '',
          nestingDepth: 0,
          hasSubagentSpec: false,
          createdMs: 0,
        };
        try {
          const blobRow = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main' LIMIT 1").get();
          if (blobRow?.data) {
            metaBlobInfo = decodeMetaBlobLight(blobRow.data);
          }
        } catch {
          // ignore
        }

        return {
          sig: sigInfo.sig,
          trajectoryId,
          trajectoryType,
          sourceNum,
          stepCount,
          lastUserInputStepIndex,
          firstPromptTitle,
          ...metaBlobInfo,
        };
      });
      if (!inspected) return null;
      inspectCache.set(cid, inspected);
      return { ...inspected, walSig: sigInfo };
    } catch {
      return null;
    }
  }

  function isPresenceLocked(cid) {
    const lockPath = path.join(absRoot, 'presence', `${cid}.lock`);
    try {
      const st = fs.statSync(lockPath, { throwIfNoEntry: false });
      if (!st) return false;
      return Date.now() - Number(st.mtimeMs || 0) < PRESENCE_LOCK_ACTIVE_MS;
    } catch {
      return false;
    }
  }

  function readAnnotationTitle(cid) {
    const annPath = path.join(absRoot, 'annotations', `${cid}.pbtxt`);
    try {
      if (!fs.existsSync(annPath)) return '';
      return parseAnnotationPbtxtTitle(fs.readFileSync(annPath, 'utf8'));
    } catch {
      return '';
    }
  }

  function isItemRunning(cid, summary) {
    if (isPresenceLocked(cid)) return true;
    if (!summary) return false;
    const rawStatus = String(summary.status || '').trim();
    const killed = Boolean(Number(summary.killed || 0));
    const notFullyIdle = Boolean(Number(summary.not_fully_idle || 0));
    if (killed) return false;
    return (
      rawStatus === 'CASCADE_RUN_STATUS_RUNNING' ||
      (notFullyIdle && rawStatus !== 'CASCADE_RUN_STATUS_IDLE')
    );
  }

  function maybeBackupSummaryDb() {
    const sumDbPath = path.join(absRoot, 'conversation_summaries.db');
    if (!fs.existsSync(sumDbPath)) return;
    const now = Date.now();
    if (now - lastBackupAtMs < BACKUP_THROTTLE_MS) return;
    lastBackupAtMs = now;

    fs.mkdirSync(backupDir, { recursive: true });
    const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
    const dstPath = path.join(backupDir, `conversation_summaries_${clientId}_${stamp}.db`);
    try {
      withReadOnlySqliteDb(sumDbPath, (db) => {
        const esc = dstPath.replace(/'/g, "''");
        db.exec(`VACUUM INTO '${esc}'`);
      });
    } catch {
      try {
        fs.copyFileSync(sumDbPath, dstPath);
        const walPath = `${sumDbPath}-wal`;
        if (fs.existsSync(walPath)) fs.copyFileSync(walPath, `${dstPath}-wal`);
      } catch {
        // ignore
      }
    }

    try {
      const files = fs
        .readdirSync(backupDir)
        .filter((n) => n.startsWith(`conversation_summaries_${clientId}_`) && n.endsWith('.db'))
        .sort()
        .reverse();
      for (const stale of files.slice(MAX_SUMMARY_BACKUPS)) {
        unlinkIfExists(path.join(backupDir, stale));
        unlinkIfExists(path.join(backupDir, `${stale}-wal`));
      }
    } catch {
      // ignore
    }
  }

  function listManifest() {
    if (!getNodeSqliteDatabaseSync()) {
      return { ok: false, error: 'sqlite_unavailable', clientId, items: [] };
    }
    const convDir = path.join(absRoot, 'conversations');
    if (!fs.existsSync(convDir)) {
      return { ok: true, clientId, items: [] };
    }

    const summaryMap = readSummaryMap();
    const entries = fs.readdirSync(convDir);
    const items = [];

    for (const name of entries) {
      if (!name.endsWith('.db')) continue;
      if (name.startsWith('.sync-tmp-')) continue;
      const cid = normalizeUuid(name.slice(0, -3));
      if (!cid) continue;

      const dbPath = path.join(convDir, name);
      const summary = summaryMap.get(cid) || null;
      if (isSummarySubagent(summary)) continue;

      const annTitle = readAnnotationTitle(cid);
      const sumTitle = String(summary?.title || '').trim();
      const sumPreview = String(summary?.preview || '').trim();
      const needTitle = !annTitle && !sumTitle && !sumPreview;

      const dbLight = inspectConversationDbCached(dbPath, cid, needTitle);
      if (!dbLight) continue;
      if (isDbLightSubagent(dbLight)) continue;

      const summaryStepCount = summary ? Math.max(0, Number(summary.step_count || 0)) : 0;
      const stepCount = Math.max(Number(dbLight.stepCount || 0), summaryStepCount);
      if (stepCount <= 0) continue;

      const title = annTitle || sumTitle || sumPreview || dbLight.firstPromptTitle || cid.slice(0, 8);
      const sumModMs = summary ? parseIsoMs(summary.last_modified_time) : 0;
      const fileMtimeMs = Number(dbLight.walSig?.mtimeMs || 0);
      const lastModifiedMs = Math.max(sumModMs, fileMtimeMs > 0 && summaryStepCount !== stepCount ? fileMtimeMs : 0) || fileMtimeMs;

      items.push({
        cid,
        stepCount,
        lastModifiedMs,
        title,
        isRunning: isItemRunning(cid, summary),
      });
    }

    items.sort((a, b) => b.lastModifiedMs - a.lastModifiedMs);
    return {
      ok: true,
      clientId,
      generatedAtMs: Date.now(),
      items,
    };
  }

  function exportConversation(rawCid) {
    const cid = normalizeUuid(rawCid);
    if (!cid) return { ok: false, error: 'invalid_cid' };
    if (!getNodeSqliteDatabaseSync()) return { ok: false, error: 'sqlite_unavailable' };

    const srcDbPath = path.join(absRoot, 'conversations', `${cid}.db`);
    if (!fs.existsSync(srcDbPath)) {
      return { ok: false, error: 'source_not_found' };
    }

    const summaryMap = readSummaryMap();
    const summary = summaryMap.get(cid) || null;
    if (isSummarySubagent(summary)) {
      return { ok: false, error: 'non_root_session' };
    }

    const dbLight = inspectConversationDbCached(srcDbPath, cid, true);
    if (!dbLight) {
      return { ok: false, error: 'source_db_unready' };
    }
    if (isDbLightSubagent(dbLight)) {
      return { ok: false, error: 'non_root_session' };
    }

    const stepCount = Math.max(
      Number(dbLight.stepCount || 0),
      summary ? Math.max(0, Number(summary.step_count || 0)) : 0
    );
    if (stepCount <= 0) {
      return { ok: false, error: 'empty_session' };
    }

    const annTitle = readAnnotationTitle(cid);
    const title =
      annTitle ||
      String(summary?.title || '').trim() ||
      String(summary?.preview || '').trim() ||
      String(dbLight.firstPromptTitle || '').trim() ||
      cid.slice(0, 8);

    const lastModifiedMs =
      parseIsoMs(summary?.last_modified_time) ||
      Number(dbLight.walSig?.mtimeMs || 0) ||
      Date.now();
    const lastUserInputMs =
      parseIsoMs(summary?.last_user_input_time) ||
      Number(dbLight.createdMs || 0) ||
      lastModifiedMs;
    const lastUserInputStepIndex =
      summary?.last_user_input_step_index != null
        ? Number(summary.last_user_input_step_index)
        : Number(dbLight.lastUserInputStepIndex ?? -1);

    const srcUris = summary ? parseWorkspaceUrisColumn(summary.workspace_uris) : [];
    const workspaceUri = srcUris[0] || String(dbLight.workspaceUri || '').trim();
    const projectId = String(summary?.project_id || dbLight.projectId || '').trim();
    const origins = readOriginsMap();
    let pcOrigin = origins[cid] || null;
    if (clientId === 'desktop') {
      pcOrigin = {
        pcProjectId: projectId || clientDef.defaultProjectId,
        pcWorkspaceUri: workspaceUri || '',
      };
      saveOriginRecord(cid, pcOrigin);
    }

    const tmpSnapPath = path.join(tmpDir, `export-${cid}-${process.pid}-${Date.now()}.db`);
    let dbGzBase64 = '';
    try {
      withReadOnlySqliteDb(srcDbPath, (srcDb) => {
        const esc = tmpSnapPath.replace(/'/g, "''");
        srcDb.exec(`VACUUM INTO '${esc}'`);
      });
      const rawDbBytes = fs.readFileSync(tmpSnapPath);
      const gzBytes = zlib.gzipSync(rawDbBytes, { level: 1 });
      dbGzBase64 = gzBytes.toString('base64');
    } finally {
      unlinkIfExists(tmpSnapPath);
      unlinkIfExists(`${tmpSnapPath}-wal`);
      unlinkIfExists(`${tmpSnapPath}-shm`);
    }

    const rawSummaryBase64 = summary?.raw_summary
      ? Buffer.from(summary.raw_summary).toString('base64')
      : '';
    const brainFiles = collectBrainArtifacts(absRoot, cid);

    return {
      ok: true,
      cid,
      tid: dbLight.trajectoryId || cid,
      sourceClientId: clientId,
      trajectoryType: dbLight.trajectoryType || 4,
      stepCount,
      title,
      lastModifiedMs,
      lastUserInputMs,
      lastUserInputStepIndex,
      createdMs: Number(dbLight.createdMs || lastUserInputMs || lastModifiedMs),
      workspaceUri,
      projectId,
      pcOrigin,
      rawSummaryBase64,
      dbGzBase64,
      brainFiles,
    };
  }

  function resolveImportProjectAndUri(bundle, existingSummary) {
    if (clientId === 'cli') {
      const originUri = bundle.pcOrigin?.pcWorkspaceUri || bundle.workspaceUri || '';
      const originProjectId = bundle.pcOrigin?.pcProjectId || bundle.projectId || '';
      if (originProjectId || originUri) {
        saveOriginRecord(bundle.cid, {
          pcProjectId: originProjectId,
          pcWorkspaceUri: originUri,
        });
      }
      const rawCandidate = bundle.workspaceUri || '';
      const androidUri = isAndroidLocalWorkspaceUri(rawCandidate)
        ? toRawWorkspaceFileUri(rawCandidate)
        : '';
      return {
        targetProjectId: clientDef.defaultProjectId,
        rawUri: androidUri,
        encodedUri: androidUri,
        workspaceUrisCol: androidUri ? JSON.stringify([androidUri]) : '[]',
      };
    }

    // Target is 'desktop' (Windows PC)
    const origins = readOriginsMap();
    const localOrigin = origins[bundle.cid] || null;
    const existingUris = existingSummary ? parseWorkspaceUrisColumn(existingSummary.workspace_uris) : [];
    const existingProjectId = String(existingSummary?.project_id || '').trim();

    let resolvedProjectId =
      existingProjectId ||
      localOrigin?.pcProjectId ||
      bundle.pcOrigin?.pcProjectId ||
      '';
    if (!resolvedProjectId || resolvedProjectId === 'default-cli-project') {
      resolvedProjectId = clientDef.defaultProjectId;
    }

    let candidateUri =
      existingUris[0] ||
      localOrigin?.pcWorkspaceUri ||
      bundle.pcOrigin?.pcWorkspaceUri ||
      '';
    if (!candidateUri && resolvedProjectId !== clientDef.defaultProjectId) {
      candidateUri = bundle.workspaceUri || '';
    }
    if (resolvedProjectId === clientDef.defaultProjectId) {
      candidateUri = '';
    }

    const rawUri = candidateUri ? toRawWorkspaceFileUri(candidateUri) : '';
    const encodedUri = candidateUri ? toDesktopEncodedWorkspaceUri(candidateUri) : '';
    if (resolvedProjectId !== clientDef.defaultProjectId || encodedUri) {
      saveOriginRecord(bundle.cid, {
        pcProjectId: resolvedProjectId,
        pcWorkspaceUri: encodedUri || rawUri,
      });
    }

    return {
      targetProjectId: resolvedProjectId,
      rawUri,
      encodedUri,
      workspaceUrisCol: encodedUri ? JSON.stringify([encodedUri]) : '',
    };
  }

  function mergeTempDbIntoExisting(dstDbPath, tmpDbPath) {
    withWritableSqliteDb(dstDbPath, (dstDb) => {
      const escTmp = tmpDbPath.replace(/'/g, "''");
      dstDb.exec(`ATTACH DATABASE '${escTmp}' AS incoming`);
      let inTx = false;
      try {
        const mainTables = new Set(
          (dstDb.prepare("SELECT name FROM main.sqlite_master WHERE type = 'table'").all() || []).map((r) =>
            String(r?.name || '')
          )
        );
        const incTables = new Set(
          (dstDb.prepare("SELECT name FROM incoming.sqlite_master WHERE type = 'table'").all() || []).map((r) =>
            String(r?.name || '')
          )
        );

        dstDb.exec('BEGIN IMMEDIATE');
        inTx = true;

        for (const tbl of COPY_DB_TABLES) {
          if (!mainTables.has(tbl) || !incTables.has(tbl)) continue;
          const mainCols = (dstDb.prepare(`PRAGMA main.table_info("${tbl}")`).all() || []).map((c) =>
            String(c?.name || '')
          );
          const incColSet = new Set(
            (dstDb.prepare(`PRAGMA incoming.table_info("${tbl}")`).all() || []).map((c) =>
              String(c?.name || '')
            )
          );
          const sharedCols = mainCols.filter((col) => col && incColSet.has(col));
          if (sharedCols.length === 0) continue;
          const colList = sharedCols.map((c) => `"${c}"`).join(', ');
          dstDb.exec(`DELETE FROM main."${tbl}"`);
          dstDb.exec(`INSERT INTO main."${tbl}" (${colList}) SELECT ${colList} FROM incoming."${tbl}"`);
        }

        dstDb.exec('COMMIT');
        inTx = false;
      } catch (err) {
        if (inTx) {
          try {
            dstDb.exec('ROLLBACK');
          } catch {
            // ignore
          }
        }
        throw err;
      } finally {
        try {
          dstDb.exec('DETACH DATABASE incoming');
        } catch {
          // ignore
        }
      }
    });
  }

  function importConversation(bundle) {
    if (!bundle || typeof bundle !== 'object') {
      return { ok: false, error: 'invalid_bundle' };
    }
    const cid = normalizeUuid(bundle.cid);
    if (!cid) return { ok: false, error: 'invalid_cid' };
    if (!getNodeSqliteDatabaseSync()) return { ok: false, error: 'sqlite_unavailable' };
    if (typeof bundle.dbGzBase64 !== 'string' || !bundle.dbGzBase64) {
      return { ok: false, error: 'missing_db_payload' };
    }

    const incomingSteps = Math.max(0, Number(bundle.stepCount || 0));
    if (incomingSteps <= 0) return { ok: false, error: 'empty_session' };

    const convDir = path.join(absRoot, 'conversations');
    const annDir = path.join(absRoot, 'annotations');
    const sumDbPath = path.join(absRoot, 'conversation_summaries.db');
    fs.mkdirSync(convDir, { recursive: true });
    fs.mkdirSync(annDir, { recursive: true });
    fs.mkdirSync(path.join(absRoot, 'brain'), { recursive: true });
    ensureSummaryDbSchema(sumDbPath);

    const summaryMap = readSummaryMap();
    const existingSummary = summaryMap.get(cid) || null;
    if (isItemRunning(cid, existingSummary)) {
      return { ok: false, skipped: true, reason: 'target_running', cid };
    }

    const dstDbPath = path.join(convDir, `${cid}.db`);
    const dstExists = fs.existsSync(dstDbPath);
    let localSteps = existingSummary ? Math.max(0, Number(existingSummary.step_count || 0)) : 0;
    if (dstExists) {
      const localLight = inspectConversationDbCached(dstDbPath, cid, false);
      if (localLight) {
        localSteps = Math.max(localSteps, Number(localLight.stepCount || 0));
      }
    }

    if (localSteps > incomingSteps) {
      return { ok: false, skipped: true, reason: 'local_newer', cid, localSteps, incomingSteps };
    }

    const gzBuf = Buffer.from(bundle.dbGzBase64, 'base64');
    const rawDbBuf = zlib.gunzipSync(gzBuf);
    if (rawDbBuf.length < SQLITE_MIN_READY_BYTES || rawDbBuf.subarray(0, 16).toString('latin1') !== SQLITE_MAGIC_PREFIX) {
      return { ok: false, error: 'corrupt_sqlite_payload' };
    }

    const { targetProjectId, rawUri, encodedUri, workspaceUrisCol } = resolveImportProjectAndUri(
      bundle,
      existingSummary
    );

    const tmpDbPath = path.join(convDir, `.sync-tmp-${cid}-${process.pid}-${Date.now()}.db`);
    let resolvedTid = normalizeUuid(bundle.tid) || cid;
    let sourceMetaBlob = null;
    let actualSteps = incomingSteps;
    let actualLastUiIdx = Number(bundle.lastUserInputStepIndex ?? -1);
    let actualTrajectoryType = Number(bundle.trajectoryType || 4);

    try {
      fs.writeFileSync(tmpDbPath, rawDbBuf);

      withWritableSqliteDb(tmpDbPath, (tmpDb) => {
        const metaRow = tmpDb
          .prepare('SELECT trajectory_id, trajectory_type FROM trajectory_meta LIMIT 1')
          .get();
        resolvedTid = normalizeUuid(metaRow?.trajectory_id) || resolvedTid;
        if (metaRow?.trajectory_type) actualTrajectoryType = Number(metaRow.trajectory_type);

        const cntRow = tmpDb.prepare('SELECT count(*) AS cnt FROM steps').get();
        actualSteps = Math.max(actualSteps, Number(cntRow?.cnt || 0));
        const uiRow = tmpDb.prepare('SELECT max(idx) AS max_idx FROM steps WHERE step_type = 14').get();
        if (uiRow && uiRow.max_idx != null) actualLastUiIdx = Number(uiRow.max_idx);

        tmpDb.exec('BEGIN IMMEDIATE');
        let inTx = true;
        try {
          tmpDb
            .prepare('UPDATE trajectory_meta SET trajectory_id = ?, cascade_id = ?, source = ?')
            .run(resolvedTid, cid, clientDef.trajectorySourceNum);

          const blobRow = tmpDb
            .prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main' LIMIT 1")
            .get();
          if (blobRow?.data) {
            sourceMetaBlob = Buffer.from(blobRow.data);
            const wsBytes = buildWorkspaceSubmessage(rawUri, clientDef.id);
            const primaryMetaUri = clientDef.id === 'cli' ? rawUri : encodedUri;
            const metaReplacements = new Map([
              [1, wsBytes.length > 0 ? encodeProtoBytesField(1, wsBytes) : null],
              [6, encodeProtoStringField(6, cid)],
              [7, primaryMetaUri ? encodeProtoStringField(7, primaryMetaUri) : null],
              [18, encodeProtoStringField(18, targetProjectId)],
            ]);
            const patchedMeta = patchProtoMessageFields(sourceMetaBlob, metaReplacements);
            tmpDb
              .prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = 'main'")
              .run(patchedMeta);
          }

          tmpDb.exec('COMMIT');
          inTx = false;
        } catch (txErr) {
          if (inTx) {
            try {
              tmpDb.exec('ROLLBACK');
            } catch {
              // ignore
            }
          }
          throw txErr;
        }
        try {
          tmpDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
          tmpDb.exec('PRAGMA journal_mode = DELETE');
        } catch {
          // ignore
        }
      });

      unlinkIfExists(`${tmpDbPath}-wal`);
      unlinkIfExists(`${tmpDbPath}-shm`);

      if (!dstExists) {
        fs.renameSync(tmpDbPath, dstDbPath);
      } else {
        mergeTempDbIntoExisting(dstDbPath, tmpDbPath);
      }
    } finally {
      unlinkIfExists(tmpDbPath);
      unlinkIfExists(`${tmpDbPath}-wal`);
      unlinkIfExists(`${tmpDbPath}-shm`);
    }

    // Write annotation file
    const title = String(bundle.title || cid.slice(0, 8)).trim() || cid.slice(0, 8);
    const modMs = Number(bundle.lastModifiedMs || Date.now());
    const lastUiMs = Number(bundle.lastUserInputMs || modMs);
    const escTitle = escapePbtxtString(title);
    const annPath = path.join(annDir, `${cid}.pbtxt`);
    const annContent =
      clientDef.id === 'desktop'
        ? `title:"${escTitle}" last_user_view_time:{seconds:${Math.floor(modMs / 1000)} nanos:0}\n`
        : `title:"${escTitle}"\n`;
    const annTmp = `${annPath}.tmp-${process.pid}`;
    fs.writeFileSync(annTmp, annContent, 'utf8');
    fs.renameSync(annTmp, annPath);

    // Write brain artifacts
    writeBrainArtifacts(absRoot, cid, bundle.brainFiles);

    // Update conversation_summaries.db
    maybeBackupSummaryDb();

    const sourceRawSummary =
      typeof bundle.rawSummaryBase64 === 'string' && bundle.rawSummaryBase64
        ? Buffer.from(bundle.rawSummaryBase64, 'base64')
        : null;
    const patchedRawSummary = buildPatchedRawSummary({
      sourceRawSummary,
      sourceMetaBlob,
      cid,
      tid: resolvedTid,
      title,
      stepCount: actualSteps,
      lastModifiedMs: modMs,
      createdMs: Number(bundle.createdMs || lastUiMs || modMs),
      lastUserInputMs: lastUiMs,
      lastUserInputStepIndex: actualLastUiIdx,
      trajectoryType: actualTrajectoryType,
      targetClientId: clientDef.id,
      targetProjectId,
      rawUri,
      encodedUri,
    });

    const modSql = formatSqliteUtcTime(modMs);
    const lastUiSql = formatSqliteUtcTime(lastUiMs);
    const groupId = String(existingSummary?.group_id || '');

    withWritableSqliteDb(sumDbPath, (sumDb) => {
      const tableCols = new Set(
        (sumDb.prepare('PRAGMA table_info(conversation_summaries)').all() || []).map((c) =>
          String(c?.name || '').trim().toLowerCase()
        )
      );
      const colVals = [
        ['conversation_id', cid],
        ['title', title],
        ['preview', title],
        ['step_count', actualSteps],
        ['last_modified_time', modSql],
        ['workspace_uris', workspaceUrisCol],
        ['status', 'CASCADE_RUN_STATUS_IDLE'],
        ['source', ''],
        ['project_id', targetProjectId],
        ['agent_name', ''],
        ['parent_conversation_id', ''],
        ['nesting_depth', 0],
        ['battle_id', ''],
        ['winning_conversation_id', ''],
        ['not_fully_idle', 0],
        ['killed', 0],
        ['last_user_input_time', lastUiSql],
        ['last_user_input_step_index', actualLastUiIdx],
        ['app_data_dir', clientDef.appDataDir],
        ['raw_summary', patchedRawSummary],
        ['group_id', groupId],
      ].filter(([col]) => tableCols.size === 0 || tableCols.has(col));

      const colsSql = colVals.map(([c]) => c).join(', ');
      const phSql = colVals.map(() => '?').join(', ');
      const stmt = sumDb.prepare(`INSERT OR REPLACE INTO conversation_summaries (${colsSql}) VALUES (${phSql})`);
      sumDb.exec('BEGIN IMMEDIATE');
      try {
        stmt.run(...colVals.map(([, v]) => v));
        sumDb.exec('COMMIT');
      } catch (err) {
        try {
          sumDb.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }
    });

    inspectCache.delete(cid);
    return {
      ok: true,
      cid,
      title,
      stepCount: actualSteps,
      updatedExisting: dstExists,
    };
  }

  return {
    clientId,
    listManifest,
    exportConversation,
    importConversation,
  };
}

module.exports = {
  SESSION_UUID_RE,
  normalizeUuid,
  createSyncStore,
};
