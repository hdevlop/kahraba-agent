import { describe, expect, it } from 'bun:test';
import { appWindowArgs, pngToIco } from '../src/desktop/app-window.js';

/** A PNG's first 24 bytes: the signature, then IHDR with its width and height. */
function pngHead(width: number, height: number): Uint8Array {
  const png = new Uint8Array(32);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(png.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return png;
}

describe('app window', () => {
  it('wraps a PNG in a one-image ICO', () => {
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
