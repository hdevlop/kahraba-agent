/**
 * Updating the Windows app from its GitHub releases: look for a newer release, download its
 * KahrabaAgent.exe, check it against the SHA-256 digest GitHub publishes for the file, then
 * run it. Running a new copy already installs it over this one (it asks this one to quit
 * first), so the update ends as any install does, with the settings and allowed pages kept.
 * Nothing happens without the person clicking Update.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { DATA_DIR } from './install.js';

export const RELEASES_URL = 'https://api.github.com/repos/hdevlop/kahraba-agent/releases/latest';
const ASSET = 'KahrabaAgent.exe';
const CHECK_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

export interface Update {
  readonly version: string;
  readonly url: string;
  /** Hex, from the release asset's "sha256:..." digest. */
  readonly sha256: string;
}

/** Whether version `a` ("0.5.1") comes after `b`, by its numbers; a pre-release never does. */
export function isNewer(a: string, b: string): boolean {
  if (a.includes('-')) return false;
  const numbers = (version: string) => (version.split('-')[0] ?? '').split('.').map((part) => Number.parseInt(part, 10) || 0);
  const [x, y] = [numbers(a), numbers(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const [p = 0, q = 0] = [x[i], y[i]];
    if (p !== q) return p > q;
  }
  return false;
}

/** The update a release offers over `current`; undefined when it is not newer or unusable. */
export function updateFrom(release: unknown, current: string): Update | undefined {
  if (!release || typeof release !== 'object') return undefined;
  const { tag_name: tag, draft, prerelease, assets } = release as {
    tag_name?: unknown;
    draft?: unknown;
    prerelease?: unknown;
    assets?: unknown;
  };
  if (typeof tag !== 'string' || draft || prerelease || !Array.isArray(assets)) return undefined;
  const version = tag.replace(/^v/, '');
  if (!/^\d+\.\d+\.\d+$/.test(version) || !isNewer(version, current)) return undefined;
  const asset = (assets as { name?: unknown; digest?: unknown; browser_download_url?: unknown }[]).find((a) => a?.name === ASSET);
  const digest = typeof asset?.digest === 'string' ? /^sha256:([0-9a-f]{64})$/i.exec(asset.digest)?.[1] : undefined;
  const url = asset?.browser_download_url;
  // Without a digest the download cannot be checked: no update rather than an unchecked one.
  if (!digest || typeof url !== 'string' || !url.startsWith('https://github.com/')) return undefined;
  return { version, url, sha256: digest.toLowerCase() };
}

/** Asks GitHub for the latest release; undefined when there is nothing newer or no answer. */
export async function checkForUpdate(current: string, url = RELEASES_URL): Promise<Update | undefined> {
  const response = await fetch(url, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'kahraba-agent' },
    signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`GitHub answered ${response.status}.`);
  return updateFrom(await response.json(), current);
}

/** Downloads the update into the agent's folder and checks its digest; returns its path. */
export async function downloadUpdate(update: Update, dir = join(DATA_DIR, 'update')): Promise<string> {
  const response = await fetch(update.url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok || !response.body) throw new Error(`The download failed (${response.status}).`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `KahrabaAgent-${update.version}.exe`);
  const hasher = new Bun.CryptoHasher('sha256');
  // A file handle closed for sure before the file runs: Windows will not start an .exe that
  // is still open for writing.
  const file = await open(path, 'w');
  const reader = response.body.getReader();
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      hasher.update(chunk.value);
      await file.write(chunk.value);
    }
  } finally {
    await file.close();
  }
  if (hasher.digest('hex') !== update.sha256) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error('The download does not match the release: try again later.');
  }
  return path;
}

/**
 * Runs the downloaded copy, which installs itself and asks this one to quit. A new .exe can
 * stay busy for a few seconds while the antivirus scans it: tries again meanwhile.
 */
export async function runUpdate(path: string, tries = 20): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      spawn(path, [], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
      return;
    } catch (error) {
      if ((error as { code?: string }).code !== 'EBUSY' || attempt >= tries) throw error;
      await Bun.sleep(500);
    }
  }
}

/** What is left of an update once it is installed (at the next start). */
export function cleanUpdates(dir = join(DATA_DIR, 'update')): void {
  rmSync(dir, { recursive: true, force: true });
}
