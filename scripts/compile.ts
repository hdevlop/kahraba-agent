/**
 * Single executables into bin/.
 *
 *   bun run compile            the Windows desktop app (bin/espagent.exe) and every CLI build
 *   bun run compile desktop    the desktop app only
 *   bun run compile linux-x64  one CLI build
 *
 * The desktop app is the tray app with its window; the CLI builds are the plain agent
 * (`espagent`, `espagent scan`, ...), for Linux and macOS or for scripts.
 */
import { $ } from 'bun';
import { version } from '../package.json';

const CLI: Record<string, string> = {
  'windows-x64': 'espagent-cli-windows-x64.exe',
  'linux-x64': 'espagent-linux-x64',
  'linux-arm64': 'espagent-linux-arm64',
  'darwin-x64': 'espagent-macos-x64',
  'darwin-arm64': 'espagent-macos-arm64',
};

const wanted = process.argv.slice(2);
for (const name of wanted) {
  if (name !== 'desktop' && !(name in CLI)) throw new Error(`Unknown target ${name}: desktop, ${Object.keys(CLI).join(', ')}`);
}
const want = (name: string) => !wanted.length || wanted.includes(name);

if (want('desktop')) {
  console.log('desktop -> bin/espagent.exe');
  // The tray thread is a second entry point: workers must be bundled alongside.
  await $`bun build src/desktop/main.ts src/desktop/tray-worker.ts --compile --minify --target=bun-windows-x64 --windows-hide-console --windows-icon=assets/espagent.ico --windows-title=espagent --windows-publisher=hdevlop --windows-description=espagent --windows-version=${version}.0 --windows-copyright=${'Copyright 2026 hdevlop'} --outfile bin/espagent.exe`.quiet();
}

for (const [target, file] of Object.entries(CLI)) {
  if (!want(target)) continue;
  console.log(`bun-${target} -> bin/${file}`);
  await $`bun build src/cli.ts --compile --minify --target=bun-${target} --outfile bin/${file}`.quiet();
}
