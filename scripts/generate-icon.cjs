'use strict';

// Generates an original 256x256 RGBA PNG app icon (AntigravityPad) with zero external dependencies.

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const SIZE = 256;

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function sdRoundedBox(px, py, cx, cy, halfW, halfH, r) {
  const qx = Math.abs(px - cx) - halfW + r;
  const qy = Math.abs(py - cy) - halfH + r;
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const denom = bax * bax + bay * bay || 1;
  const h = Math.max(0, Math.min(1, (pax * bax + pay * bay) / denom));
  return Math.hypot(pax - bax * h, pay - bay * h);
}

function blendPixel(buf, idx, r, g, b, alpha) {
  const a = Math.max(0, Math.min(1, alpha));
  const inv = 1 - a;
  buf[idx] = Math.round(buf[idx] * inv + r * a);
  buf[idx + 1] = Math.round(buf[idx + 1] * inv + g * a);
  buf[idx + 2] = Math.round(buf[idx + 2] * inv + b * a);
}

function generateIconBuffer() {
  const raw = Buffer.alloc(SIZE * (1 + SIZE * 4));
  const cx = 128;
  const cy = 128;

  for (let y = 0; y < SIZE; y += 1) {
    const rowStart = y * (1 + SIZE * 4);
    raw[rowStart] = 0; // filter none
    for (let x = 0; x < SIZE; x += 1) {
      const idx = rowStart + 1 + x * 4;
      const bgD = sdRoundedBox(x + 0.5, y + 0.5, cx, cy, 118, 118, 50);
      if (bgD > 1) {
        raw[idx] = 0;
        raw[idx + 1] = 0;
        raw[idx + 2] = 0;
        raw[idx + 3] = 0;
        continue;
      }

      const bgAlpha = Math.max(0, Math.min(1, 0.5 - bgD));
      // Subtle diagonal dark slate gradient
      const t = (x + y) / (SIZE * 2);
      raw[idx] = Math.round(19 + t * 12);
      raw[idx + 1] = Math.round(20 + t * 14);
      raw[idx + 2] = Math.round(24 + t * 20);
      raw[idx + 3] = Math.round(bgAlpha * 255);

      // Subtle inner glow ring
      const glowDist = Math.hypot(x - 128, y - 96);
      if (glowDist < 95) {
        blendPixel(raw, idx, 138, 180, 248, (1 - glowDist / 95) * 0.14);
      }

      // Stylized Antigravity "A" delta + floating orbital arc
      const leftLeg = sdSegment(x + 0.5, y + 0.5, 128, 56, 74, 192);
      const rightLeg = sdSegment(x + 0.5, y + 0.5, 128, 56, 182, 192);
      const bridgeArc = Math.abs(Math.hypot(x + 0.5 - 128, (y + 0.5 - 166) * 1.45) - 62);
      const inArcSector = y >= 132 && y <= 172 && x >= 68 && x <= 188;

      const dShape = Math.min(
        Math.min(leftLeg, rightLeg) - 11.5,
        inArcSector ? bridgeArc - 7.5 : 999
      );

      if (dShape < 1.2) {
        const shapeAlpha = Math.max(0, Math.min(1, 0.6 - dShape));
        // Blue-cyan top-to-bottom gradient
        const gt = Math.max(0, Math.min(1, (y - 56) / 136));
        const r = Math.round(168 - gt * 42);
        const g = Math.round(199 - gt * 12);
        const b = Math.round(250 - gt * 8);
        blendPixel(raw, idx, r, g, b, shapeAlpha);
      }

      // Small floating orb near apex (symbolic anti-gravity node)
      const dotD = Math.hypot(x + 0.5 - 128, y + 0.5 - 118) - 10.5;
      if (dotD < 1.2) {
        const dotAlpha = Math.max(0, Math.min(1, 0.6 - dotD));
        blendPixel(raw, idx, 129, 201, 149, dotAlpha);
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(SIZE, 0);
  ihdr.writeUInt32BE(SIZE, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function main() {
  const outPath = path.resolve(
    process.argv[2] || path.join(__dirname, '..', 'android', 'app', 'res', 'drawable', 'ic_launcher.png')
  );
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, generateIconBuffer());
  console.log(`Generated original icon: ${outPath}`);
}

main();
