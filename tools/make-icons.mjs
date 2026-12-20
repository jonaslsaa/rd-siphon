#!/usr/bin/env node
// Regenerates the RD-Siphon icon: extension/icons/icon.svg and icon-{16,32,48,128}.png.
//
//   node tools/make-icons.mjs
//
// The mark is defined once, below, as a few primitives in a 0..1 tile space. The
// same primitives are written out as SVG and rasterised to PNG by a small
// supersampling renderer, so no external rasteriser is needed (only node:zlib).
//
// The mark: a horseshoe magnet (open at the top, mint pole tips) catching a
// downward arrow, on a rounded tile in the accent green family of ui/tokens.js.

import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'extension', 'icons');

// ---------------------------------------------------------------- the mark ---

const COLORS = {
  tileTop: '#16b981',
  tileBottom: '#08875b',
  mark: '#ffffff',
  tip: '#a7f3d0',
};

const px16 = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v / 16]));

/**
 * Geometry in tile units (the tile spans 0..1). `fine` is used for 48 and 128
 * px; small sizes get slightly heavier strokes so they stay legible.
 */
function geometry(fine) {
  const g = fine
    ? { r: 0.215, w: 0.135, cy: 0.585, top: 0.27, tip: 0.09, gap: 0.028, shaft: 0.085, sTop: 0.15, hTop: 0.36, hW: 0.255, hTip: 0.6 }
    : // Snapped to the 16 px grid (values are px / 16), so 16 and 32 stay crisp.
      px16({ r: 4.5, w: 3, cy: 8.5, top: 3, tip: 2, gap: 1, shaft: 2, sTop: 1.5, hTop: 6, hW: 5, hTip: 10.5 });
  const cx = 0.5;
  return {
    radius: fine ? 0.22 : 0.2, // tile corner radius
    // Horseshoe: two legs from `top` down to `cy`, joined by a half annulus.
    magnet: { cx, cy: g.cy, r: g.r, w: g.w, top: g.top + g.tip + g.gap },
    // Pole tips: same width as the legs, separated from them by a small gap.
    tips: [-1, 1].map((s) => ({ x: cx + s * g.r - g.w / 2, y: g.top, w: g.w, h: g.tip })),
    // Downward arrow, one polygon.
    arrow: [
      [cx - g.shaft / 2, g.sTop],
      [cx + g.shaft / 2, g.sTop],
      [cx + g.shaft / 2, g.hTop],
      [cx + g.hW / 2, g.hTop],
      [cx, g.hTip],
      [cx - g.hW / 2, g.hTop],
      [cx - g.shaft / 2, g.hTop],
    ],
  };
}

/** Transparent margin around the tile, as a fraction of the icon size. */
const INSET = { 16: 0, 32: 0.5 / 32, 48: 1 / 48, 128: 8 / 128 };

// ------------------------------------------------------------- hit testing ---

function inRoundRect(x, y, x0, y0, w, h, r) {
  if (x < x0 || y < y0 || x > x0 + w || y > y0 + h) return false;
  const dx = Math.max(x0 + r - x, 0, x - (x0 + w - r));
  const dy = Math.max(y0 + r - y, 0, y - (y0 + h - r));
  return dx * dx + dy * dy <= r * r;
}

function inMagnet(x, y, m) {
  const half = m.w / 2;
  if (y <= m.cy) {
    if (y < m.top) return false;
    return Math.abs(x - (m.cx - m.r)) <= half || Math.abs(x - (m.cx + m.r)) <= half;
  }
  const d = Math.hypot(x - m.cx, y - m.cy);
  return Math.abs(d - m.r) <= half;
}

function inPolygon(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

const hex = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));

/** RGBA (0..255, straight alpha) of one sample point in tile space, or null. */
function sample(x, y, g) {
  if (!inRoundRect(x, y, 0, 0, 1, 1, g.radius)) return null;
  for (const t of g.tips) if (x >= t.x && x <= t.x + t.w && y >= t.y && y <= t.y + t.h) return hex(COLORS.tip);
  if (inMagnet(x, y, g.magnet) || inPolygon(x, y, g.arrow)) return hex(COLORS.mark);
  const a = hex(COLORS.tileTop);
  const b = hex(COLORS.tileBottom);
  return a.map((v, i) => v + (b[i] - v) * y);
}

function render(size) {
  const g = geometry(size >= 48);
  const inset = INSET[size] * size;
  const tile = size - inset * 2;
  const N = 8; // N×N samples per pixel
  const px = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let pxl = 0; pxl < size; pxl++) {
      let r = 0, gg = 0, b = 0, a = 0;
      for (let sy = 0; sy < N; sy++) {
        for (let sx = 0; sx < N; sx++) {
          const x = (pxl + (sx + 0.5) / N - inset) / tile;
          const y = (py + (sy + 0.5) / N - inset) / tile;
          const c = sample(x, y, g);
          if (!c) continue;
          r += c[0]; gg += c[1]; b += c[2]; a++;
        }
      }
      const o = (py * size + pxl) * 4;
      if (a) {
        px[o] = Math.round(r / a);
        px[o + 1] = Math.round(gg / a);
        px[o + 2] = Math.round(b / a);
        px[o + 3] = Math.round((a / (N * N)) * 255);
      }
    }
  }
  return encodePNG(size, size, px);
}

// ------------------------------------------------------------ PNG encoding ---

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePNG(w, h, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// --------------------------------------------------------------------- SVG ---

function svg() {
  const g = geometry(true);
  const S = 128;
  const n = (v) => +(v * S).toFixed(2);
  const m = g.magnet;
  const legL = m.cx - m.r;
  const legR = m.cx + m.r;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${S} ${S}" width="${S}" height="${S}">
  <!-- Generated by tools/make-icons.mjs; edit the geometry there. -->
  <defs>
    <linearGradient id="tile" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${COLORS.tileTop}"/>
      <stop offset="1" stop-color="${COLORS.tileBottom}"/>
    </linearGradient>
  </defs>
  <rect width="${S}" height="${S}" rx="${n(g.radius)}" fill="url(#tile)"/>
  <path d="M${n(legL)} ${n(m.top)}V${n(m.cy)}A${n(m.r)} ${n(m.r)} 0 0 0 ${n(legR)} ${n(m.cy)}V${n(m.top)}" fill="none" stroke="${COLORS.mark}" stroke-width="${n(m.w)}"/>
${g.tips.map((t) => `  <rect x="${n(t.x)}" y="${n(t.y)}" width="${n(t.w)}" height="${n(t.h)}" fill="${COLORS.tip}"/>`).join('\n')}
  <path d="M${g.arrow.map(([x, y]) => `${n(x)} ${n(y)}`).join('L')}Z" fill="${COLORS.mark}"/>
</svg>
`;
}

// -------------------------------------------------------------------- main ---

mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, 'icon.svg'), svg());
for (const size of [16, 32, 48, 128]) {
  writeFileSync(join(OUT, `icon-${size}.png`), render(size));
  console.log(`wrote extension/icons/icon-${size}.png`);
}
console.log('wrote extension/icons/icon.svg');
