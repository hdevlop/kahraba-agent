/**
 * Makes the agent's icons from KahrabaLab's K (assets/kahrabalab-k.png, an 8-bit RGBA PNG):
 * src/desktop/logo-pixels.ts (the K at 256 px, packed, which the tray draws from at run time),
 * assets/kahraba-agent.ico (the executable's) and src/desktop/ui/icon.png (the window's,
 * bundled with its page). With a folder argument, also writes PNG previews there.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const SOURCE = 'assets/kahrabalab-k.png';
const LOGO_SIZE = 256;

/** An 8-bit RGBA, non-interlaced PNG's pixels (all KahrabaLab's icons are). */
function decodePng(png: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  const data: Uint8Array[] = [];
  while (at < png.length) {
    const length = view.getUint32(at);
    const type = new TextDecoder().decode(png.subarray(at + 4, at + 8));
    const body = png.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      const [depth, color, , , interlace] = body.subarray(8, 13);
      if (depth !== 8 || color !== 6 || interlace !== 0) throw new Error(`${SOURCE} must be 8-bit RGBA, not interlaced.`);
    } else if (type === 'IDAT') data.push(body);
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * 4;
  const rgba = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const left = x >= 4 ? rgba[y * stride + x - 4]! : 0;
      const up = y ? rgba[(y - 1) * stride + x]! : 0;
      const upLeft = y && x >= 4 ? rgba[(y - 1) * stride + x - 4]! : 0;
      let value = line[x]!;
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const [pa, pb, pc] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - upLeft)];
        value += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      rgba[y * stride + x] = value & 0xff;
    }
  }
  return { width, height, rgba };
}

/** Halves a square image until it is `size` wide (box filter, weighted by alpha). */
function shrink(rgba: Uint8Array, from: number, size: number): Uint8Array {
  let pixels = rgba;
  let width = from;
  while (width > size) {
    const half = width / 2;
    const out = new Uint8Array(half * half * 4);
    for (let y = 0; y < half; y++) {
      for (let x = 0; x < half; x++) {
        let [r, g, b, a] = [0, 0, 0, 0];
        for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]] as const) {
          const at = ((y * 2 + dy) * width + x * 2 + dx) * 4;
          const alpha = pixels[at + 3]!;
          r += pixels[at]! * alpha;
          g += pixels[at + 1]! * alpha;
          b += pixels[at + 2]! * alpha;
          a += alpha;
        }
        const at = (y * half + x) * 4;
        if (a) [out[at], out[at + 1], out[at + 2], out[at + 3]] = [r / a, g / a, b / a, a / 4].map(Math.round) as [number, number, number, number];
      }
    }
    pixels = out;
    width = half;
  }
  return pixels;
}

const source = decodePng(readFileSync(SOURCE));
if (source.width !== source.height || source.width % LOGO_SIZE !== 0) throw new Error(`${SOURCE} must be square, a multiple of ${LOGO_SIZE}.`);
const packed = deflateSync(shrink(source.rgba, source.width, LOGO_SIZE), { level: 9 }).toString('base64');
writeFileSync(
  'src/desktop/logo-pixels.ts',
  `// Made by scripts/make-icon.ts from ${SOURCE}: do not edit.\n` +
    `/** KahrabaLab's K, ${LOGO_SIZE} px square, RGBA, deflated, base64. */\n` +
    `export const LOGO_SIZE = ${LOGO_SIZE};\n` +
    `export const LOGO_BASE64 =\n  '${packed}';\n`,
);

// The icons draw from the module just written.
const { drawIcon, encodeIco, encodePng } = await import('../src/desktop/icons.js');
mkdirSync('assets', { recursive: true });
writeFileSync('assets/kahraba-agent.ico', encodeIco([16, 20, 24, 32, 40, 48, 64, 256]));
writeFileSync('src/desktop/ui/icon.png', encodePng(drawIcon(128), 128, 128));
console.log('src/desktop/logo-pixels.ts, assets/kahraba-agent.ico, src/desktop/ui/icon.png');

const previews = process.argv[2];
if (previews) {
  writeFileSync(join(previews, 'icon-256.png'), encodePng(drawIcon(256), 256, 256));
  // The tray sizes, scaled up 8x without smoothing, side by side.
  const statuses = ['idle', 'ready', 'pairing'] as const;
  const scale = 8;
  const size = 24;
  const width = size * scale * statuses.length;
  const out = new Uint8Array(width * size * scale * 4);
  statuses.forEach((status, i) => {
    const icon = drawIcon(size, status);
    for (let y = 0; y < size * scale; y++) {
      for (let x = 0; x < size * scale; x++) {
        const from = (Math.floor(y / scale) * size + Math.floor(x / scale)) * 4;
        const to = (y * width + i * size * scale + x) * 4;
        out.set(icon.subarray(from, from + 4), to);
      }
    }
  });
  writeFileSync(join(previews, 'tray-24.png'), encodePng(out, width, size * scale));
}
