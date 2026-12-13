import { describe, expect, it } from 'bun:test';
import { appWindowArgs, pngToIco } from '../src/desktop/app-window.js';
import { decodePng, encodePng } from '../src/desktop/icons.js';

/** A PNG's first 24 bytes: the signature, then IHDR with its width and height. */
function pngHead(width: number, height: number): Uint8Array {
  const png = new Uint8Array(32);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(png.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return png;
}

/** The sides of an ICO's images, in order. */
function icoSides(ico: Uint8Array): number[] {
  const count = new DataView(ico.buffer, ico.byteOffset).getUint16(4, true);
  return Array.from({ length: count }, (_, i) => ico[6 + 16 * i] || 256);
}

/** A square PNG of `side`: a yellow disc on a clear ground. */
function disc(side: number): Uint8Array {
  const rgba = new Uint8Array(side * side * 4);
  for (let y = 0; y < side; y++)
    for (let x = 0; x < side; x++)
      if ((x - side / 2) ** 2 + (y - side / 2) ** 2 < (side / 2.5) ** 2) rgba.set([0xf5, 0xc2, 0x42, 255], (y * side + x) * 4);
  return encodePng(rgba, side, side);
}

describe('app window', () => {
  it('scales a site PNG to each side Windows draws, keeping the PNG itself as the largest', () => {
    const png = disc(192);
    const ico = pngToIco(png)!;
    expect(icoSides(ico)).toEqual([16, 20, 24, 32, 40, 48, 64, 96, 128, 192]);
    const view = new DataView(ico.buffer);
    const last = 6 + 16 * 9;
    const at = view.getUint32(last + 12, true);
    expect(ico.subarray(at, at + view.getUint32(last + 8, true))).toEqual(png);
    // The 48 px one is drawn smoothly: the disc's edge has pixels partly covered.
    const entry = 6 + 16 * 5;
    const start = view.getUint32(entry + 12, true);
    const small = decodePng(ico.subarray(start, start + view.getUint32(entry + 8, true)))!;
    expect([small.width, small.height]).toEqual([48, 48]);
    const alphas = new Set(Array.from({ length: 48 * 48 }, (_, i) => small.rgba[i * 4 + 3]));
    expect([...alphas].some((a) => a! > 0 && a! < 255)).toBe(true);
  });

  it('scales a PNG past 256 down to 256 at most', () => {
    expect(icoSides(pngToIco(disc(512))!)).toEqual([16, 20, 24, 32, 40, 48, 64, 96, 128, 256]);
  });

  it('wraps a PNG it cannot decode in a one-image ICO', () => {
    const png = pngHead(192, 192);
    const ico = pngToIco(png)!;
    const view = new DataView(ico.buffer);
    expect([view.getUint16(0, true), view.getUint16(2, true), view.getUint16(4, true)]).toEqual([0, 1, 1]);
    expect([ico[6], ico[7]]).toEqual([192, 192]);
    expect(view.getUint32(14, true)).toBe(png.length);
    expect(view.getUint32(18, true)).toBe(22);
    expect(ico.subarray(22)).toEqual(png);
    // 256 and over are written as 0.
    expect([...pngToIco(pngHead(512, 512))!.subarray(6, 8)]).toEqual([0, 0]);
  });

  it('refuses what is not a PNG', () => {
    expect(pngToIco(new TextEncoder().encode('<html>not an icon</html>'))).toBeUndefined();
  });

  it('opens the site in app mode, in a profile of its own, without extensions', () => {
    const args = appWindowArgs('chrome', 'https://app.test/editor');
    expect(args[0]).toBe('--app=https://app.test/editor');
    expect(args[1]).toMatch(/^--user-data-dir=.*app-chrome$/);
    expect(args).toContain('--disable-extensions');
  });
});
