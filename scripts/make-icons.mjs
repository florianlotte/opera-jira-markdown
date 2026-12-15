// Draws the toolbar icons (a document sheet with a down arrow) and writes them as PNG files in
// icons/: "active" (blue, downloads enabled) and "locked" (grey). Dev only, Node built-ins only:
//   node scripts/make-icons.mjs
import { mkdirSync, writeFileSync } from 'node:fs';
import { deflateSync, crc32 } from 'node:zlib';

const SIZES = [16, 32, 48, 128];
const COLORS = { active: [0x1a, 0x73, 0xe8], locked: [0x80, 0x86, 0x8b] };
const SAMPLES = 4; // supersampling per axis, for anti-aliased edges

// Shapes in unit coordinates (0..1), painted in order.
const SHEET = [
  [0.18, 0.04],
  [0.62, 0.04],
  [0.84, 0.26],
  [0.84, 0.96],
  [0.18, 0.96],
];
const FOLD = [
  [0.62, 0.04],
  [0.62, 0.26],
  [0.84, 0.26],
];
const ARROW = [
  [0.44, 0.34],
  [0.58, 0.34],
  [0.58, 0.58],
  [0.71, 0.58],
  [0.51, 0.84],
  [0.31, 0.58],
  [0.44, 0.58],
];

function inside(poly, x, y) {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

function draw(size, rgb) {
  const fold = rgb.map((c) => Math.round(c + (255 - c) * 0.55));
  const pixels = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++)
    for (let px = 0; px < size; px++) {
      let r = 0,
        g = 0,
        b = 0,
        a = 0;
      for (let sy = 0; sy < SAMPLES; sy++)
        for (let sx = 0; sx < SAMPLES; sx++) {
          const x = (px + (sx + 0.5) / SAMPLES) / size;
          const y = (py + (sy + 0.5) / SAMPLES) / size;
          let color = null;
          if (inside(SHEET, x, y)) color = rgb;
          if (inside(FOLD, x, y)) color = fold;
          if (inside(ARROW, x, y)) color = [255, 255, 255];
          if (!color) continue;
          r += color[0];
          g += color[1];
          b += color[2];
          a++;
        }
      const o = (py * size + px) * 4;
      if (a) {
        pixels[o] = Math.round(r / a);
        pixels[o + 1] = Math.round(g / a);
        pixels[o + 2] = Math.round(b / a);
        pixels[o + 3] = Math.round((255 * a) / (SAMPLES * SAMPLES));
      }
    }
  return pixels;
}

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function png(size, pixels) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  const rows = Buffer.alloc(size * (size * 4 + 1)); // each row starts with filter type 0
  for (let y = 0; y < size; y++)
    pixels.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const dir = new URL('../icons/', import.meta.url);
mkdirSync(dir, { recursive: true });
for (const [name, rgb] of Object.entries(COLORS))
  for (const size of SIZES) {
    const file = new URL(`${name}-${size}.png`, dir);
    writeFileSync(file, png(size, draw(size, rgb)));
    console.log('wrote', file.pathname);
  }
