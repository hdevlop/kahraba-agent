/**
 * Signs the Windows builds in bin/ with your code signing certificate, so Windows (Smart App
 * Control, SmartScreen) lets them run. Run it after `bun run compile`:
 *
 *   SIGN_CERT_THUMBPRINT=<sha1>  bun run sign    a certificate in your store (a USB token, a cloud HSM)
 *   SIGN_PFX=<file> SIGN_PFX_PASSWORD=<...> bun run sign    a certificate in a .pfx file
 *
 * signtool comes with the Windows SDK; SIGNTOOL names it when it is somewhere else.
 * SIGN_TIMESTAMP_URL picks another RFC 3161 timestamp server. Each file is signed with
 * SHA-256 and timestamped, so the signature outlives the certificate, then checked.
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const FILES = ['bin/KahrabaAgent.exe', 'bin/kahraba-agent-cli-windows-x64.exe'];
const TIMESTAMP = process.env.SIGN_TIMESTAMP_URL ?? 'http://timestamp.digicert.com';

function fail(message: string): never {
  console.error(`sign: ${message}`);
  process.exit(1);
}

/** The newest x64 signtool of the installed Windows SDKs. */
function findSigntool(): string | undefined {
  if (process.env.SIGNTOOL) return process.env.SIGNTOOL;
  const kits = 'C:\\Program Files (x86)\\Windows Kits\\10\\bin';
  if (!existsSync(kits)) return undefined;
  const versions = readdirSync(kits)
    .filter((name) => /^10\./.test(name))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const version of versions) {
    const tool = join(kits, version, 'x64', 'signtool.exe');
    if (existsSync(tool)) return tool;
  }
  return undefined;
}

function certificate(): string[] {
  const thumbprint = process.env.SIGN_CERT_THUMBPRINT;
  if (thumbprint) return ['/sha1', thumbprint.replace(/\s/g, '')];
  const pfx = process.env.SIGN_PFX;
  if (pfx) {
    if (!existsSync(pfx)) fail(`${pfx} does not exist.`);
    return ['/f', pfx, ...(process.env.SIGN_PFX_PASSWORD ? ['/p', process.env.SIGN_PFX_PASSWORD] : [])];
  }
  return fail('set SIGN_CERT_THUMBPRINT (a certificate in your store) or SIGN_PFX (a .pfx file).');
}

if (process.platform !== 'win32') fail('signtool runs on Windows.');
const signtool = findSigntool() ?? fail('no signtool: install the Windows SDK, or set SIGNTOOL.');
const cert = certificate();
const files = FILES.filter((file) => existsSync(file));
if (!files.length) fail('nothing to sign: run `bun run compile` first.');

function run(args: string[]): void {
  const result = Bun.spawnSync([signtool, ...args], { stdout: 'inherit', stderr: 'inherit' });
  if (result.exitCode !== 0) fail(`signtool ${args[0]} failed (${result.exitCode}).`);
}

for (const file of files) {
  console.log(`signing ${file}`);
  run(['sign', '/fd', 'sha256', '/tr', TIMESTAMP, '/td', 'sha256', '/d', 'Kahraba Agent', ...cert, file]);
  run(['verify', '/pa', '/q', file]);
}
console.log(`signed ${files.length} file${files.length === 1 ? '' : 's'}.`);
