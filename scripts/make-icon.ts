/**
 * Writes the icons drawn by src/desktop/icons.ts: assets/kahraba-agent.ico (the executable's) and
 * src/desktop/ui/icon.png (the window's, bundled with its page). With a folder argument, also
 * writes PNG previews there.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { drawIcon, encodeIco, encodePng, type TrayStatus } from '../src/desktop/icons.js';

mkdirSync('assets', { recursive: true });
writeFileSync('assets/kahraba-agent.ico', encodeIco([16, 20, 24, 32, 40, 48, 64, 256]));
writeFileSync('src/desktop/ui/icon.png', encodePng(drawIcon(64), 64, 64));
console.log('assets/kahraba-agent.ico, src/desktop/ui/icon.png');

const previews = process.argv[2];
if (previews) {
  writeFileSync(join(previews, 'icon-256.png'), encodePng(drawIcon(256), 256, 256));
  // The tray sizes, scaled up 8x without smoothing, side by side.
  const statuses: TrayStatus[] = ['idle', 'ready', 'pairing'];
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
