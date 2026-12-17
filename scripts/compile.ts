/**
 * Single executables into bin/.
 *
 *   bun run compile            the Windows desktop app (bin/KahrabaAgent.exe) and every CLI build
 *   bun run compile desktop    the desktop app only
 *   bun run compile linux-x64  one CLI build
 *
 * The desktop app is the tray app with its window; the CLI builds are the plain agent
 * (`kahraba-agent`, `kahraba-agent scan`, ...), for Linux and macOS or for scripts.
 */
import { $ } from 'bun';
import { version } from '../package.json';
import { fixExeIcon } from './exe-icon.js';

const CLI: Record<string, string> = {
  'windows-x64': 'kahraba-agent-cli-windows-x64.exe',
  'linux-x64': 'kahraba-agent-linux-x64',
  'linux-arm64': 'kahraba-agent-linux-arm64',
  'darwin-x64': 'kahraba-agent-macos-x64',
  'darwin-arm64': 'kahraba-agent-macos-arm64',
};

const wanted = process.argv.slice(2);
for (const name of wanted) {
  if (name !== 'desktop' && !(name in CLI)) throw new Error(`Unknown target ${name}: desktop, ${Object.keys(CLI).join(', ')}`);
}
const want = (name: string) => !wanted.length || wanted.includes(name);

if (want('desktop')) {
  console.log('desktop -> bin/KahrabaAgent.exe');
  // The tray thread is a second entry point: workers must be bundled alongside.
  await $`bun build src/desktop/main.ts src/desktop/tray-worker.ts --compile --minify --external serialport --target=bun-windows-x64 --windows-hide-console --windows-icon=assets/kahraba-agent.ico --windows-title=${'Kahraba Agent'} --windows-publisher=hdevlop --windows-description=${'Kahraba Agent'} --windows-version=${version}.0 --windows-copyright=${'Copyright 2026 hdevlop'} --outfile bin/KahrabaAgent.exe`.quiet();
  // Bun leaves its own icon group in, which Explorer shows: see exe-icon.ts.
  fixExeIcon('bin/KahrabaAgent.exe');
}

for (const [target, file] of Object.entries(CLI)) {
  if (!want(target)) continue;
  console.log(`bun-${target} -> bin/${file}`);
  await $`bun build src/cli.ts --compile --minify --external serialport --target=bun-${target} --outfile bin/${file}`.quiet();
}
