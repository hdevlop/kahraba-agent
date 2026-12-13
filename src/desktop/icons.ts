/**
 * Kahraba Agent's icon: KahrabaLab's yellow K (assets/kahrabalab-k.png, kept as logo-pixels.ts
 * by scripts/make-icon.ts), scaled to the size asked for, with an optional status dot for the
 * tray. Pixels are RGBA, top row first.
 */
import { deflateSync, inflateSync } from 'node:zlib';
import { LOGO_BASE64, LOGO_SIZE } from './logo-pixels.js';

export type TrayStatus = 'idle' | 'ready' | 'pairing';

/** A dark ring around the dot, so it stands apart from the K on any taskbar. */
const RING = [0x2a, 0x2f, 0x2b];
const DOT: Record<TrayStatus, number[]> = {
  idle: [0xae, 0xb2, 0xa9],
  ready: [0x8f, 0xdc, 0xb9],
  pairing: [0xff, 0x7b, 0x6b],
};

let logo: Uint8Array | undefined;
/** The K's pixels, LOGO_SIZE square, unpacked once. */
function logoPixels(): Uint8Array {
  logo ??= new Uint8Array(inflateSync(Buffer.from(LOGO_BASE64, 'base64')));
  return logo;
}

/** The K scaled to `size`. */
const scaledLogo = (size: number) => scaleSquare(logoPixels(), LOGO_SIZE, size);

/**
 * Square RGBA pixels, `side` wide, scaled to `size`: each pixel averages the source pixels it
 * covers, weighted by their alpha, so the edges stay smooth at 16 px as at 256.
 */
export function scaleSquare(source: Uint8Array, side: number, size: number): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  const scale = side / size;
  for (let y = 0; y < size; y++) {
    const y0 = Math.floor(y * scale);
    const y1 = Math.max(y0 + 1, Math.floor((y + 1) * scale));
    for (let x = 0; x < size; x++) {
      const x0 = Math.floor(x * scale);
      const x1 = Math.max(x0 + 1, Math.floor((x + 1) * scale));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          const at = (Math.min(sy, side - 1) * side + Math.min(sx, side - 1)) * 4;
          const alpha = source[at + 3]!;
          r += source[at]! * alpha;
          g += source[at + 1]! * alpha;
          b += source[at + 2]! * alpha;
          a += alpha;
        }
      }
      const at = (y * size + x) * 4;
      const count = (y1 - y0) * (x1 - x0);
      if (a) {
        out[at] = Math.round(r / a);
        out[at + 1] = Math.round(g / a);
        out[at + 2] = Math.round(b / a);
        out[at + 3] = Math.round(a / count);
      }
    }
  }
  return out;
}

/** The dot's colour over one pixel (4x4 samples): its share of dot and ring. */
function dotCover(px: number, py: number, size: number, status: TrayStatus): { color: number[]; cover: number } | undefined {
  let dot = 0;
  let ring = 0;
  for (let sy = 0; sy < 4; sy++) {
    for (let sx = 0; sx < 4; sx++) {
      const d = Math.hypot((px + (sx + 0.5) / 4) / size - 0.8, (py + (sy + 0.5) / 4) / size - 0.8);
      if (d < 0.15) dot++;
      else if (d < 0.2) ring++;
    }
  }
  if (!dot && !ring) return undefined;
  const color = DOT[status].map((c, i) => Math.round((c * dot + RING[i]! * ring) / (dot + ring)));
  return { color, cover: (dot + ring) / 16 };
}

/** RGBA pixels: the K, and over it the status dot when given. */
export function drawIcon(size: number, status?: TrayStatus): Uint8Array {
  const pixels = scaledLogo(size);
  if (!status) return pixels;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const dot = dotCover(px, py, size, status);
      if (!dot) continue;
      const at = (py * size + px) * 4;
      const under = pixels[at + 3]! / 255;
      const alpha = dot.cover + under * (1 - dot.cover);
      for (let i = 0; i < 3; i++) {
        pixels[at + i] = Math.round((dot.color[i]! * dot.cover + pixels[at + i]! * under * (1 - dot.cover)) / alpha);
      }
      pixels[at + 3] = Math.round(alpha * 255);
    }
  }
  return pixels;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

export function encodePng(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header.set([8, 6, 0, 0, 0], 8); // 8-bit RGBA
  const raw = new Uint8Array(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/**
 * A PNG's pixels as RGBA: 8-bit RGB or RGBA, not interlaced, as icons are saved. Undefined
 * for anything else (palettes, 16-bit, interlacing), which the caller then leaves as it is.
 */
export function decodePng(png: Uint8Array): { width: number; height: number; rgba: Uint8Array } | undefined {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (png.length < 33 || signature.some((byte, i) => png[i] !== byte)) return undefined;
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  const [depth, color, , , interlace] = png.subarray(24, 29);
  const channels = color === 6 ? 4 : color === 2 ? 3 : 0;
  if (depth !== 8 || !channels || interlace !== 0 || !width || !height || width * height > 4096 * 4096) return undefined;
  const data: Uint8Array[] = [];
  for (let at = 8; at + 12 <= png.length; ) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(...png.subarray(at + 4, at + 8));
    if (type === 'IDAT') data.push(png.subarray(at + 8, at + 8 + length));
    if (type === 'IEND') break;
    at += 12 + length;
  }
  let raw: Uint8Array;
  try {
    raw = new Uint8Array(inflateSync(Buffer.concat(data)));
  } catch {
    return undefined;
  }
  const stride = width * channels;
  if (raw.length < height * (stride + 1)) return undefined;
  const pixels = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const at = y * stride + x;
      const left = x >= channels ? pixels[at - channels]! : 0;
      const up = y ? pixels[at - stride]! : 0;
      const corner = y && x >= channels ? pixels[at - stride - channels]! : 0;
      let predict = 0;
      if (filter === 1) predict = left;
      else if (filter === 2) predict = up;
      else if (filter === 3) predict = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - corner;
        const [pa, pb, pc] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - corner)];
        predict = pa <= pb && pa <= pc ? left : pb <= pc ? up : corner;
      } else if (filter !== 0) return undefined;
      pixels[at] = (row[x]! + predict) & 0xff;
    }
  }
  if (channels === 4) return { width, height, rgba: pixels };
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba.set(pixels.subarray(i * 3, i * 3 + 3), i * 4);
    rgba[i * 4 + 3] = 255;
  }
  return { width, height, rgba };
}

/** An .ico holding PNG images of the given sizes. */
export function encodeIco(sizes: number[], status?: TrayStatus): Uint8Array {
  return icoOf(sizes.map((size) => ({ size, png: encodePng(drawIcon(size, status), size, size) })));
}

/** An .ico of square PNG images, each with its side. */
export function icoOf(entries: { size: number; png: Uint8Array }[]): Uint8Array {
  const sizes = entries.map((entry) => entry.size);
  const images = entries.map((entry) => entry.png);
  const head = 6 + 16 * sizes.length;
  const out = new Uint8Array(head + images.reduce((n, i) => n + i.length, 0));
  const view = new DataView(out.buffer);
  view.setUint16(2, 1, true);
  view.setUint16(4, sizes.length, true);
  let offset = head;
  sizes.forEach((size, i) => {
    const entry = 6 + 16 * i;
    out[entry] = size >= 256 ? 0 : size;
    out[entry + 1] = size >= 256 ? 0 : size;
    view.setUint16(entry + 4, 1, true);
    view.setUint16(entry + 6, 32, true);
    view.setUint32(entry + 8, images[i]!.length, true);
    view.setUint32(entry + 12, offset, true);
    out.set(images[i]!, offset);
    offset += images[i]!.length;
  });
  return out;
}
