import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkForUpdate, downloadUpdate, isNewer, updateFrom } from '../src/desktop/update.js';

const bytes = new TextEncoder().encode('a new KahrabaAgent.exe');
const sha256 = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');

function release(tag: string, extra: Record<string, unknown> = {}) {
  return {
    tag_name: tag,
    draft: false,
    prerelease: false,
    assets: [
      { name: 'kahraba-agent-cli-windows-x64.exe', digest: `sha256:${'0'.repeat(64)}`, browser_download_url: 'https://github.com/x/cli.exe' },
      { name: 'KahrabaAgent.exe', digest: `sha256:${sha256}`, browser_download_url: 'https://github.com/x/KahrabaAgent.exe' },
    ],
    ...extra,
  };
}

let cleanup: (() => unknown)[] = [];
afterEach(() => {
  for (const step of cleanup.reverse()) step();
  cleanup = [];
});

describe('updates', () => {
  it('compares versions by their numbers', () => {
    expect(isNewer('0.5.2', '0.5.1')).toBe(true);
    expect(isNewer('0.10.0', '0.9.9')).toBe(true);
    expect(isNewer('0.5.1', '0.5.1')).toBe(false);
    expect(isNewer('0.4.9', '0.5.0')).toBe(false);
    expect(isNewer('0.6.0-beta.1', '0.5.0')).toBe(false);
  });

  it('offers the Windows app of a newer release, with its digest', () => {
    expect(updateFrom(release('v0.5.2'), '0.5.1')).toEqual({
      version: '0.5.2',
      url: 'https://github.com/x/KahrabaAgent.exe',
      sha256,
    });
    expect(updateFrom(release('v0.5.1'), '0.5.1')).toBeUndefined();
    expect(updateFrom(release('v0.6.0', { prerelease: true }), '0.5.1')).toBeUndefined();
    expect(updateFrom(release('v0.6.0', { draft: true }), '0.5.1')).toBeUndefined();
    expect(updateFrom(null, '0.5.1')).toBeUndefined();
  });

  it('offers nothing it cannot check, or from elsewhere than GitHub', () => {
    const noDigest = release('v0.6.0', { assets: [{ name: 'KahrabaAgent.exe', browser_download_url: 'https://github.com/x/KahrabaAgent.exe' }] });
    expect(updateFrom(noDigest, '0.5.1')).toBeUndefined();
    const elsewhere = release('v0.6.0', {
      assets: [{ name: 'KahrabaAgent.exe', digest: `sha256:${sha256}`, browser_download_url: 'https://evil.test/KahrabaAgent.exe' }],
    });
    expect(updateFrom(elsewhere, '0.5.1')).toBeUndefined();
  });

  it('asks the releases API, and downloads only a file that matches the digest', async () => {
    const server = Bun.serve({
      port: 0,
      fetch: (request) => {
        const path = new URL(request.url).pathname;
        if (path === '/latest') return Response.json(release('v9.0.0'));
        if (path === '/good.exe') return new Response(bytes);
        return new Response('tampered');
      },
    });
    cleanup.push(() => server.stop(true));
    const found = await checkForUpdate('0.5.1', `http://127.0.0.1:${server.port}/latest`);
    expect(found?.version).toBe('9.0.0');

    const dir = mkdtempSync(join(tmpdir(), 'agent-update-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = await downloadUpdate({ ...found!, url: `http://127.0.0.1:${server.port}/good.exe` }, dir);
    expect(readFileSync(path)).toEqual(Buffer.from(bytes));

    const bad = downloadUpdate({ ...found!, url: `http://127.0.0.1:${server.port}/bad.exe` }, dir);
    await expect(bad).rejects.toThrow('does not match');
    expect(existsSync(dir)).toBe(false);
  });
});
