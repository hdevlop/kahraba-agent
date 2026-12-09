/**
 * Kahraba Agent's icon, drawn in code: a yellow chip on kahrabalab's chalkboard, with an optional
 * status dot for the tray. Pixels are RGBA, top row first.
 */
import { deflateSync } from 'node:zlib';

export type TrayStatus = 'idle' | 'ready' | 'pairing';

const BOARD = [0x2a, 0x2f, 0x2b];
const YELLOW = [0xf6, 0xc4, 0x45];
const DOT: Record<TrayStatus, number[]> = {
  idle: [0xae, 0xb2, 0xa9],
  ready: [0x8f, 0xdc, 0xb9],
  pairing: [0xff, 0x7b, 0x6b],
};

/** Signed distance to a rounded box centered at (cx, cy) with half sizes (hx, hy). */
function box(x: number, y: number, cx: number, cy: number, hx: number, hy: number, r: number): number {
  const qx = Math.abs(x - cx) - hx + r;
  const qy = Math.abs(y - cy) - hy + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

/** The color at a point of the unit square, or undefined where transparent. */
function shade(x: number, y: number, status: TrayStatus | undefined): number[] | undefined {
  if (status) {
    const d = Math.hypot(x - 0.79, y - 0.79);
    if (d < 0.17) return DOT[status];
    if (d < 0.23) return BOARD;
  }
  if (box(x, y, 0.5, 0.5, 0.5, 0.5, 0.22) > 0) return undefined;
  // The chip: a body, a dark die, three pins a side.
  if (box(x, y, 0.5, 0.5, 0.075, 0.075, 0.02) < 0) return BOARD;
  if (box(x, y, 0.5, 0.5, 0.2, 0.2, 0.05) < 0) return YELLOW;
  for (const offset of [-0.13, 0, 0.13]) {
    if (box(x, y, 0.5 + offset, 0.5, 0.035, 0.31, 0.02) < 0) return YELLOW;
    if (box(x, y, 0.5, 0.5 + offset, 0.31, 0.035, 0.02) < 0) return YELLOW;
  }
  return BOARD;
}

/** RGBA pixels, 4x4 supersampled. */
export function drawIcon(size: number, status?: TrayStatus): Uint8Array {
  const pixels = new Uint8Array(size * size * 4);
  const samples = 4;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const color = shade((px + (sx + 0.5) / samples) / size, (py + (sy + 0.5) / samples) / size, status);
          if (!color) continue;
          r += color[0]!;
          g += color[1]!;
          b += color[2]!;
          a++;
        }
      }
      const at = (py * size + px) * 4;
      if (a) {
        pixels[at] = Math.round(r / a);
        pixels[at + 1] = Math.round(g / a);
        pixels[at + 2] = Math.round(b / a);
        pixels[at + 3] = Math.round((a / (samples * samples)) * 255);
      }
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

/** An .ico holding PNG images of the given sizes. */
export function encodeIco(sizes: number[], status?: TrayStatus): Uint8Array {
  const images = sizes.map((size) => encodePng(drawIcon(size, status), size, size));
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
