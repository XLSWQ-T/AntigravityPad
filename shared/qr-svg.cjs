'use strict';

const crypto = require('node:crypto');

// Zero-dependency ISO/IEC 18004 Byte-mode QR Code encoder (EC Level L, Versions 1-10)
// + AntigravityPad pairing URI & ECDH/AES-256-GCM pairing crypto helpers.

const VERSIONS_L = [
  null,
  { version: 1, size: 21, total: 26, data: 19, ecPerBlock: 7, blocks: [19], align: [] },
  { version: 2, size: 25, total: 44, data: 34, ecPerBlock: 10, blocks: [34], align: [6, 18] },
  { version: 3, size: 29, total: 70, data: 55, ecPerBlock: 15, blocks: [55], align: [6, 22] },
  { version: 4, size: 33, total: 100, data: 80, ecPerBlock: 20, blocks: [80], align: [6, 26] },
  { version: 5, size: 37, total: 134, data: 108, ecPerBlock: 26, blocks: [108], align: [6, 30] },
  { version: 6, size: 41, total: 172, data: 136, ecPerBlock: 18, blocks: [68, 68], align: [6, 34] },
  { version: 7, size: 45, total: 196, data: 156, ecPerBlock: 20, blocks: [78, 78], align: [6, 22, 38] },
  { version: 8, size: 49, total: 242, data: 194, ecPerBlock: 24, blocks: [97, 97], align: [6, 24, 42] },
  { version: 9, size: 53, total: 292, data: 232, ecPerBlock: 30, blocks: [116, 116], align: [6, 26, 46] },
  { version: 10, size: 57, total: 346, data: 274, ecPerBlock: 18, blocks: [68, 68, 69, 69], align: [6, 28, 50] },
];

// GF(256) arithmetic tables for primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_EXP[i + 255] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(dataBytes, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const res = new Uint8Array(dataBytes.length + ecCount);
  res.set(dataBytes, 0);
  for (let i = 0; i < dataBytes.length; i += 1) {
    const factor = res[i];
    if (factor === 0) continue;
    for (let j = 0; j < gen.length; j += 1) {
      res[i + j] ^= gfMul(gen[j], factor);
    }
  }
  return Array.from(res.subarray(dataBytes.length));
}

function selectVersionL(byteLen) {
  for (let v = 1; v < VERSIONS_L.length; v += 1) {
    const info = VERSIONS_L[v];
    const countBits = v >= 10 ? 16 : 8;
    const neededBits = 4 + countBits + byteLen * 8;
    if (neededBits <= info.data * 8) return info;
  }
  throw new Error(`QR payload too long (${byteLen} bytes > max Level L v10 capacity)`);
}

function encodeCodewords(bytes, ver) {
  const bits = [];
  const pushBits = (val, width) => {
    for (let i = width - 1; i >= 0; i -= 1) {
      bits.push((val >>> i) & 1);
    }
  };

  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, ver.version >= 10 ? 16 : 8);
  for (const b of bytes) pushBits(b, 8);

  const capBits = ver.data * 8;
  const term = Math.min(4, capBits - bits.length);
  for (let i = 0; i < term; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataWords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let w = 0;
    for (let j = 0; j < 8; j += 1) w = (w << 1) | bits[i + j];
    dataWords.push(w);
  }
  const padBytes = [0xec, 0x11];
  let pi = 0;
  while (dataWords.length < ver.data) {
    dataWords.push(padBytes[pi++ % 2]);
  }

  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (const blockLen of ver.blocks) {
    const slice = dataWords.slice(offset, offset + blockLen);
    offset += blockLen;
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeEc(slice, ver.ecPerBlock));
  }

  const out = [];
  const maxDataLen = Math.max(...ver.blocks);
  for (let c = 0; c < maxDataLen; c += 1) {
    for (const blk of dataBlocks) {
      if (c < blk.length) out.push(blk[c]);
    }
  }
  for (let c = 0; c < ver.ecPerBlock; c += 1) {
    for (const blk of ecBlocks) {
      out.push(blk[c]);
    }
  }
  return out;
}

function drawFunctionPatterns(ver) {
  const s = ver.size;
  const modules = Array.from({ length: s }, () => new Array(s).fill(false));
  const isFunc = Array.from({ length: s }, () => new Array(s).fill(false));

  const setFunc = (r, c, val) => {
    if (r < 0 || r >= s || c < 0 || c >= s) return;
    modules[r][c] = Boolean(val);
    isFunc[r][c] = true;
  };

  const drawFinder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r < 0 || r >= s || c < 0 || c >= s) continue;
        const inBox = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark =
          inBox &&
          (dr === 0 ||
            dr === 6 ||
            dc === 0 ||
            dc === 6 ||
            (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFunc(r, c, dark);
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, s - 7);
  drawFinder(s - 7, 0);

  // Dark module
  setFunc(s - 8, 8, true);

  // Reserve format information bits
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i += 1) setFunc(8, s - 8 + i, false);
  for (let i = 0; i < 7; i += 1) setFunc(s - 7 + i, 8, false);

  // Timing patterns
  for (let i = 8; i <= s - 9; i += 1) {
    const bit = i % 2 === 0;
    setFunc(6, i, bit);
    setFunc(i, 6, bit);
  }

  // Alignment patterns
  const coords = ver.align;
  for (let i = 0; i < coords.length; i += 1) {
    for (let j = 0; j < coords.length; j += 1) {
      if ((i === 0 && j === 0) || (i === 0 && j === coords.length - 1) || (i === coords.length - 1 && j === 0)) {
        continue;
      }
      const cr = coords[i];
      const cc = coords[j];
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunc(cr + dr, cc + dc, dark);
        }
      }
    }
  }

  // Version info for v >= 7 (BCH(18,6) mod 0x1f25)
  if (ver.version >= 7) {
    let rem = ver.version;
    for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const vBits = (ver.version << 12) | rem;
    for (let i = 0; i < 18; i += 1) {
      const bit = ((vBits >>> i) & 1) !== 0;
      const a = Math.floor(i / 3);
      const b = s - 11 + (i % 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  return { modules, isFunc };
}

function placeCodewords(modules, isFunc, codewords) {
  const s = modules.length;
  const bitStream = [];
  for (const w of codewords) {
    for (let b = 7; b >= 0; b -= 1) bitStream.push(((w >>> b) & 1) !== 0);
  }
  let idx = 0;
  let upward = true;
  for (let right = s - 1; right >= 1; right -= 2) {
    if (right === 6) right -= 1;
    for (let step = 0; step < s; step += 1) {
      const r = upward ? s - 1 - step : step;
      for (let colOff = 0; colOff < 2; colOff += 1) {
        const c = right - colOff;
        if (!isFunc[r][c]) {
          modules[r][c] = idx < bitStream.length ? bitStream[idx++] : false;
        }
      }
    }
    upward = !upward;
  }
}

function maskBit(maskIdx, r, c) {
  switch (maskIdx) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function writeFormatInfo(modules, maskIdx) {
  const s = modules.length;
  // EC Level L = 0b01
  const data = (0b01 << 3) | (maskIdx & 7);
  let rem = data;
  for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;

  const bitAt = (i) => ((bits >>> i) & 1) !== 0;
  // Top-left
  for (let i = 0; i <= 5; i += 1) modules[8][i] = bitAt(14 - i);
  modules[8][7] = bitAt(8);
  modules[8][8] = bitAt(7);
  modules[7][8] = bitAt(6);
  for (let i = 0; i <= 5; i += 1) modules[5 - i][8] = bitAt(5 - i);
  // Split copy
  for (let i = 0; i < 7; i += 1) modules[s - 1 - i][8] = bitAt(14 - i);
  for (let i = 0; i < 8; i += 1) modules[8][s - 8 + i] = bitAt(7 - i);
}

function computePenalty(modules) {
  const s = modules.length;
  let score = 0;

  // N1: 5+ same-color in row/col
  const evalRun = (len) => (len >= 5 ? 3 + (len - 5) : 0);
  for (let r = 0; r < s; r += 1) {
    let run = 1;
    let prev = modules[r][0];
    for (let c = 1; c < s; c += 1) {
      if (modules[r][c] === prev) {
        run += 1;
      } else {
        score += evalRun(run);
        prev = modules[r][c];
        run = 1;
      }
    }
    score += evalRun(run);
  }
  for (let c = 0; c < s; c += 1) {
    let run = 1;
    let prev = modules[0][c];
    for (let r = 1; r < s; r += 1) {
      if (modules[r][c] === prev) {
        run += 1;
      } else {
        score += evalRun(run);
        prev = modules[r][c];
        run = 1;
      }
    }
    score += evalRun(run);
  }

  // N2: 2x2 blocks
  for (let r = 0; r < s - 1; r += 1) {
    for (let c = 0; c < s - 1; c += 1) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        score += 3;
      }
    }
  }

  // N3: finder-like 1:1:3:1:1 patterns (with 4 light modules either side)
  const checkLine = (getter) => {
    for (let i = 0; i <= s - 11; i += 1) {
      const p0 =
        getter(i) &&
        !getter(i + 1) &&
        getter(i + 2) &&
        getter(i + 3) &&
        getter(i + 4) &&
        !getter(i + 5) &&
        getter(i + 6) &&
        !getter(i + 7) &&
        !getter(i + 8) &&
        !getter(i + 9) &&
        !getter(i + 10);
      const p1 =
        !getter(i) &&
        !getter(i + 1) &&
        !getter(i + 2) &&
        !getter(i + 3) &&
        getter(i + 4) &&
        !getter(i + 5) &&
        getter(i + 6) &&
        getter(i + 7) &&
        getter(i + 8) &&
        !getter(i + 9) &&
        getter(i + 10);
      if (p0 || p1) score += 40;
    }
  };
  for (let r = 0; r < s; r += 1) checkLine((c) => modules[r][c]);
  for (let c = 0; c < s; c += 1) checkLine((r) => modules[r][c]);

  // N4: dark ratio deviation from 50%
  let darkCount = 0;
  for (let r = 0; r < s; r += 1) {
    for (let c = 0; c < s; c += 1) {
      if (modules[r][c]) darkCount += 1;
    }
  }
  const percent = (darkCount * 100) / (s * s);
  const k = Math.floor(Math.abs(percent - 50) / 5);
  score += k * 10;

  return score;
}

function encodeQrMatrix(text) {
  const bytes = Buffer.from(String(text || ''), 'utf8');
  const ver = selectVersionL(bytes.length);
  const codewords = encodeCodewords(bytes, ver);
  const { modules: base, isFunc } = drawFunctionPatterns(ver);
  placeCodewords(base, isFunc, codewords);

  let bestMask = 0;
  let bestScore = Infinity;
  let bestMatrix = null;

  for (let m = 0; m < 8; m += 1) {
    const candidate = base.map((row, r) =>
      row.map((val, c) => (!isFunc[r][c] && maskBit(m, r, c) ? !val : val))
    );
    writeFormatInfo(candidate, m);
    const score = computePenalty(candidate);
    if (score < bestScore) {
      bestScore = score;
      bestMask = m;
      bestMatrix = candidate;
    }
  }

  return {
    version: ver.version,
    size: ver.size,
    mask: bestMask,
    modules: bestMatrix,
  };
}

function renderQrTerminal(text, { quiet = 2 } = {}) {
  const { size, modules } = encodeQrMatrix(text);
  const total = size + quiet * 2;
  const isDark = (r, c) => {
    const mr = r - quiet;
    const mc = c - quiet;
    if (mr < 0 || mr >= size || mc < 0 || mc >= size) return false;
    return modules[mr][mc];
  };
  const lines = [];
  for (let r = 0; r < total; r += 2) {
    let line = '';
    for (let c = 0; c < total; c += 1) {
      // Invert polarity visually? Light quiet border uses spaces on dark terminals -> dark cell = block!
      // Actually cameras handle dark-on-light best: invert? Wait: light background = █, dark module = ' ' looks inverted.
      // Better: let white cell = '█' and dark module = ' ' when quiet border is '█'! That gives a true white quiet zone around dark QR modules on dark terminals!
      const top = isDark(r, c);
      const bot = r + 1 < total ? isDark(r + 1, c) : false;
      if (!top && !bot) line += '█';
      else if (top && bot) line += ' ';
      else if (!top && bot) line += '▀';
      else line += '▄';
    }
    lines.push(line);
  }
  return lines.join('\n');
}

function renderQrSvg(text, { quiet = 4, scale = 6 } = {}) {
  const { size, modules } = encodeQrMatrix(text);
  const total = size + quiet * 2;
  const px = total * scale;
  let pathD = '';
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r][c]) {
        const x = (c + quiet) * scale;
        const y = (r + quiet) * scale;
        pathD += `M${x},${y}h${scale}v${scale}h-${scale}z`;
      }
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${px} ${px}" width="${px}" height="${px}" shape-rendering="crispEdges">` +
    `<rect width="100%" height="100%" fill="#ffffff"/>` +
    `<path d="${pathD}" fill="#000000"/>` +
    `</svg>`
  );
}

// ---------------------------------------------------------------------------
// Pairing URI helpers: agypad://pair?ip=...&p=4403&k=<base64url>&n=<pcName>
// ---------------------------------------------------------------------------

function toBase64Url(buf) {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function fromBase64Url(str) {
  const padLen = (4 - (str.length % 4)) % 4;
  const b64 = String(str || '').replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen);
  return Buffer.from(b64, 'base64');
}

function buildPairingUri({ ip = '', port = 4403, secretHex, pcName = 'PC' }) {
  const hex = String(secretHex || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    throw new Error('secretHex must be 64 hex chars');
  }
  const keyB64 = toBase64Url(Buffer.from(hex, 'hex'));
  const params = [];
  if (ip) params.push(`ip=${encodeURIComponent(String(ip).trim())}`);
  params.push(`p=${Number(port) || 4403}`);
  params.push(`k=${keyB64}`);
  if (pcName) params.push(`n=${encodeURIComponent(String(pcName).trim().slice(0, 48))}`);
  return `agypad://pair?${params.join('&')}`;
}

function parsePairingUri(rawUri) {
  const raw = String(rawUri || '').trim();
  if (!raw) return { ok: false, error: 'empty_uri' };
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, error: 'invalid_uri' };
  }
  if (parsed.protocol !== 'agypad:' || parsed.hostname !== 'pair') {
    return { ok: false, error: 'unsupported_scheme' };
  }
  const kParam = parsed.searchParams.get('k') || '';
  const secretParam = parsed.searchParams.get('secret') || '';
  let secretHex = '';
  if (secretParam && /^[0-9a-f]{64}$/i.test(secretParam)) {
    secretHex = secretParam.toLowerCase();
  } else if (kParam) {
    const buf = fromBase64Url(kParam);
    if (buf.length === 32) {
      secretHex = buf.toString('hex');
    }
  }
  if (!/^[0-9a-f]{64}$/.test(secretHex)) {
    return { ok: false, error: 'invalid_secret' };
  }
  const ip = String(parsed.searchParams.get('ip') || '').trim();
  const portRaw = Number(parsed.searchParams.get('p') || parsed.searchParams.get('port') || 4403);
  const port = Number.isInteger(portRaw) && portRaw > 0 && portRaw <= 65535 ? portRaw : 4403;
  const pcName = String(parsed.searchParams.get('n') || parsed.searchParams.get('name') || 'PC').trim();
  return { ok: true, ip, port, secretHex, pcName };
}

// ---------------------------------------------------------------------------
// Firewall-bypassing 6-digit PIN + ECDH (prime256v1) + AES-256-GCM pairing
// ---------------------------------------------------------------------------

function timingSafeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function derivePairAesKey(sharedSecretBuf, pin, offerId) {
  return crypto
    .createHash('sha256')
    .update(Buffer.concat([sharedSecretBuf, Buffer.from(`:${pin}:${offerId}`, 'utf8')]))
    .digest();
}

function createPcPairSession({ pcName = 'PC', ttlMs = 5 * 60 * 1000 } = {}) {
  const pin = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const offerId = crypto.randomBytes(6).toString('hex');
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const pcPubHex = ecdh.getPublicKey('hex');
  const pcNameB64 = Buffer.from(String(pcName || 'PC').slice(0, 48), 'utf8').toString('base64url');
  const offerBody = `${offerId}:${pcPubHex}:${pcNameB64}`;
  const offerHmac = crypto.createHmac('sha256', pin).update(`offer:${offerBody}`).digest('hex');
  return {
    pin,
    offerId,
    ecdh,
    pcPubHex,
    pcNameB64,
    offerHmac,
    packet: `AGY_PAIR_OFFER:${offerBody}:${offerHmac}`,
    createdAtMs: Date.now(),
    expiresAtMs: Date.now() + ttlMs,
    attempts: 0,
  };
}

function parsePairOfferPacket(text) {
  const parts = String(text || '').trim().split(':');
  if (parts.length !== 5 || parts[0] !== 'AGY_PAIR_OFFER') return null;
  const [, offerId, pcPubHex, pcNameB64, offerHmac] = parts;
  if (!/^[0-9a-f]{12}$/i.test(offerId) || !/^[0-9a-f]{130}$/i.test(pcPubHex) || !/^[0-9a-f]{64}$/i.test(offerHmac)) {
    return null;
  }
  let pcName = 'PC';
  try {
    pcName = Buffer.from(pcNameB64, 'base64url').toString('utf8') || 'PC';
  } catch {
    pcName = 'PC';
  }
  return { offerId, pcPubHex, pcNameB64, offerHmac, pcName, offerBody: `${offerId}:${pcPubHex}:${pcNameB64}` };
}

function verifyPairOfferPin(offer, pin) {
  if (!offer || !/^\d{6}$/.test(String(pin || ''))) return false;
  const expected = crypto.createHmac('sha256', String(pin)).update(`offer:${offer.offerBody}`).digest('hex');
  return timingSafeHexEqual(offer.offerHmac, expected);
}

function createPadPairClaim(offer, pin) {
  if (!verifyPairOfferPin(offer, pin)) return null;
  const padEcdh = crypto.createECDH('prime256v1');
  padEcdh.generateKeys();
  const padPubHex = padEcdh.getPublicKey('hex');
  const shared = padEcdh.computeSecret(Buffer.from(offer.pcPubHex, 'hex'));
  const aesKey = derivePairAesKey(shared, pin, offer.offerId);
  const claimHmac = crypto
    .createHmac('sha256', aesKey)
    .update(`claim:${offer.offerId}:${padPubHex}`)
    .digest('hex');
  return {
    offerId: offer.offerId,
    aesKey,
    packet: `AGY_PAIR_CLAIM:${offer.offerId}:${padPubHex}:${claimHmac}`,
  };
}

function completePcPairOffer(session, claimPacketText, secretHex) {
  if (!session || Date.now() > session.expiresAtMs || session.attempts >= 12) {
    return { ok: false, error: 'session_expired' };
  }
  const parts = String(claimPacketText || '').trim().split(':');
  if (parts.length !== 4 || parts[0] !== 'AGY_PAIR_CLAIM') {
    return { ok: false, error: 'invalid_claim' };
  }
  const [, offerId, padPubHex, claimHmac] = parts;
  if (offerId !== session.offerId || !/^[0-9a-f]{130}$/i.test(padPubHex) || !/^[0-9a-f]{64}$/i.test(claimHmac)) {
    return { ok: false, error: 'claim_mismatch' };
  }
  session.attempts += 1;
  let shared;
  try {
    shared = session.ecdh.computeSecret(Buffer.from(padPubHex, 'hex'));
  } catch {
    return { ok: false, error: 'bad_pubkey' };
  }
  const aesKey = derivePairAesKey(shared, session.pin, session.offerId);
  const expected = crypto
    .createHmac('sha256', aesKey)
    .update(`claim:${session.offerId}:${padPubHex}`)
    .digest('hex');
  if (!timingSafeHexEqual(claimHmac, expected)) {
    return { ok: false, error: 'bad_claim_hmac' };
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
  cipher.setAAD(Buffer.from(session.offerId, 'utf8'));
  const enc = Buffer.concat([cipher.update(Buffer.from(secretHex, 'hex')), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    ok: true,
    packet: `AGY_PAIR_DONE:${session.offerId}:${iv.toString('hex')}:${enc.toString('hex')}:${tag.toString('hex')}`,
  };
}

function decryptPadPairDone(donePacketText, expectedOfferId, aesKey) {
  const parts = String(donePacketText || '').trim().split(':');
  if (parts.length !== 5 || parts[0] !== 'AGY_PAIR_DONE') return null;
  const [, offerId, ivHex, cipherHex, tagHex] = parts;
  if (offerId !== expectedOfferId) return null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, Buffer.from(ivHex, 'hex'));
    decipher.setAAD(Buffer.from(offerId, 'utf8'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const dec = Buffer.concat([decipher.update(Buffer.from(cipherHex, 'hex')), decipher.final()]);
    if (dec.length !== 32) return null;
    return dec.toString('hex');
  } catch {
    return null;
  }
}

module.exports = {
  encodeQrMatrix,
  renderQrTerminal,
  renderQrSvg,
  buildPairingUri,
  parsePairingUri,
  createPcPairSession,
  parsePairOfferPacket,
  verifyPairOfferPin,
  createPadPairClaim,
  completePcPairOffer,
  decryptPadPairDone,
};
