/**
 * A page's site in a window of its own: Chrome (or Edge) in app mode, with a browser profile
 * the agent keeps and extensions turned off, so ad blockers and screen recorders that run in
 * every page of the person's own profile do not run in it. Optionally a desktop shortcut that
 * opens the same window, with the site's icon.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppWindowRequest } from '../agent.js';
import { decodePng, encodePng, icoOf, scaleSquare } from './icons.js';
import { DATA_DIR, findEdge } from './install.js';

const LOCAL = process.env.LOCALAPPDATA ?? join(process.env.USERPROFILE ?? '.', 'AppData', 'Local');
const ICON_MAX_BYTES = 1024 * 1024;
const ICON_TIMEOUT_MS = 5000;

interface Browser {
  readonly name: 'chrome' | 'edge';
  readonly exe: string;
}

/** Chrome where Windows installs it, for everyone or for this user. */
export function findChrome(): string | undefined {
  const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], LOCAL];
  for (const root of roots) {
    if (!root) continue;
    const path = join(root, 'Google', 'Chrome', 'Application', 'chrome.exe');
    if (existsSync(path)) return path;
  }
  return undefined;
}

/** Chrome when installed (what most people use), else Edge, which every Windows 10 and 11 has. */
function findBrowser(): Browser | undefined {
  const chrome = findChrome();
  if (chrome) return { name: 'chrome', exe: chrome };
  const edge = findEdge();
  return edge ? { name: 'edge', exe: edge } : undefined;
}

/**
 * The browser's arguments: the profile is the browser's own (Chrome and Edge cannot share
 * one), the same for every site, so signing in once lasts.
 */
export function appWindowArgs(browser: Browser['name'], url: string): string[] {
  return [
    `--app=${url}`,
    `--user-data-dir=${join(DATA_DIR, `app-${browser}`)}`,
    '--disable-extensions',
    '--no-first-run',
    '--no-default-browser-check',
  ];
}

/** One argument on a shortcut's command line; none of these hold a double quote. */
const quoted = (arg: string) => (/[\s]/.test(arg) ? arg.replace(/^(--[^=]+=)(.*)$/, '$1"$2"') : arg);

/** The sides Windows draws icons at, from a list's 16 to a large desktop's 256. */
const ICON_SIZES = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];

/**
 * The site's PNG as an ICO, what a shortcut's icon must be: the PNG scaled down smoothly to
 * each side Windows draws, since Windows shrinks a lone large image to 48 px with jagged
 * edges. A square PNG it cannot decode goes in as it is, which Windows reads since Vista.
 */
export function pngToIco(png: Uint8Array): Uint8Array | undefined {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (png.length < 24 || signature.some((byte, i) => png[i] !== byte)) return undefined;
  const image = decodePng(png);
  if (image && image.width === image.height) {
    const side = image.width;
    const sizes = ICON_SIZES.filter((size) => size < Math.min(side, 256));
    const entries = sizes.map((size) => ({ size, png: encodePng(scaleSquare(image.rgba, side, size), size, size) }));
    // The PNG itself, unless it is past 256, the largest an ICO holds: then 256 scaled.
    if (side <= 256) entries.push({ size: side, png });
    else entries.push({ size: 256, png: encodePng(scaleSquare(image.rgba, side, 256), 256, 256) });
    return icoOf(entries);
  }
  return wholePng(png);
}

/** The PNG as the ICO's one image. */
function wholePng(png: Uint8Array): Uint8Array {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const side = (n: number) => (n >= 256 ? 0 : n);
  const ico = new Uint8Array(22 + png.length);
  const out = new DataView(ico.buffer);
  out.setUint16(2, 1, true); // an icon
  out.setUint16(4, 1, true); // one image
  ico[6] = side(view.getUint32(16));
  ico[7] = side(view.getUint32(20));
  out.setUint16(10, 1, true); // planes
  out.setUint16(12, 32, true); // bits per pixel
  out.setUint32(14, png.length, true);
  out.setUint32(18, 22, true);
  ico.set(png, 22);
  return ico;
}

/** The site's PNG saved as an ICO in the agent's folder; undefined when it cannot be had. */
async function siteIcon(request: AppWindowRequest): Promise<string | undefined> {
  if (!request.icon) return undefined;
  try {
    const response = await fetch(request.icon, { signal: AbortSignal.timeout(ICON_TIMEOUT_MS), redirect: 'error' });
    if (!response.ok) return undefined;
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > ICON_MAX_BYTES) return undefined;
    const ico = pngToIco(bytes);
    if (!ico) return undefined;
    const dir = join(DATA_DIR, 'app-icons');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${new URL(request.origin).host.replace(/[^a-z0-9.-]/gi, '_')}.ico`);
    writeFileSync(path, ico);
    return path;
  } catch {
    return undefined;
  }
}

/** Puts `name`.lnk on the desktop (OneDrive's too, when it holds the desktop). */
function makeShortcut(name: string, browser: Browser, args: string[], icon: string | undefined): boolean {
  // Everything travels in the environment, so nothing in it is read as PowerShell.
  const result = Bun.spawnSync(
    [
      'powershell',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '$desktop = [Environment]::GetFolderPath("Desktop"); ' +
        '$s = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $desktop ($env:APP_LNK + ".lnk"))); ' +
        '$s.TargetPath = $env:APP_EXE; $s.Arguments = $env:APP_ARGS; ' +
        'if ($env:APP_ICON) { $s.IconLocation = "$($env:APP_ICON),0" }; ' +
        '$s.Description = $env:APP_DESCRIPTION; $s.Save()',
    ],
    {
      env: {
        ...process.env,
        APP_LNK: name,
        APP_EXE: browser.exe,
        APP_ARGS: args.map(quoted).join(' '),
        APP_ICON: icon ?? '',
        APP_DESCRIPTION: `${name}, without browser extensions`,
      },
      stdout: 'ignore',
      stderr: 'ignore',
      windowsHide: true,
    },
  );
  return result.exitCode === 0;
}

/** Opens the window, then makes the shortcut when asked; throws when no browser is found. */
export async function openAppWindow(request: AppWindowRequest): Promise<{ shortcut: boolean }> {
  const browser = findBrowser();
  if (!browser) throw new Error('Neither Chrome nor Edge was found on this computer.');
  const args = appWindowArgs(browser.name, request.url);
  spawn(browser.exe, args, { detached: true, stdio: 'ignore' }).unref();
  if (!request.shortcut) return { shortcut: false };
  return { shortcut: makeShortcut(request.shortcut, browser, args, await siteIcon(request)) };
}
