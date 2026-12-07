/**
 * Installing for the current user, without admin rights: the executable goes to
 * %LOCALAPPDATA%\Programs\espagent, with a Start menu shortcut, an entry in Settings > Apps
 * (for uninstalling), the espagent:// link, and (when chosen) a Run entry to start with Windows.
 * Registry changes go through reg.exe, the shortcut through PowerShell: both signed Windows tools.
 */
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

const LOCAL = process.env.LOCALAPPDATA ?? join(process.env.USERPROFILE ?? '.', 'AppData', 'Local');
export const INSTALL_DIR = join(LOCAL, 'Programs', 'espagent');
export const INSTALLED_EXE = join(INSTALL_DIR, 'espagent.exe');
/** The running instance's port and token, the Edge profile, the log. */
export const DATA_DIR = join(LOCAL, 'espagent');
const SHORTCUT = join(process.env.APPDATA ?? join(LOCAL, '..', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'espagent.lnk');

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const UNINSTALL_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\espagent';
const PROTOCOL_KEY = 'HKCU\\Software\\Classes\\espagent';

/** Running as a compiled espagent.exe (not `bun src/desktop/main.ts`). */
export function isCompiled(): boolean {
  return !/[\\/]bun(\.exe)?$/i.test(process.execPath);
}

export function isInstalledCopy(): boolean {
  return process.execPath.toLowerCase() === INSTALLED_EXE.toLowerCase();
}

function reg(args: string[]): boolean {
  return Bun.spawnSync(['reg', ...args], { stdout: 'ignore', stderr: 'ignore', windowsHide: true }).exitCode === 0;
}

function setValue(key: string, name: string | undefined, data: string, type = 'REG_SZ'): void {
  reg(['add', key, ...(name === undefined ? ['/ve'] : ['/v', name]), '/t', type, '/d', data, '/f']);
}

/** Copies this executable into place and registers it. Throws when the copy fails. */
export function install(version: string): void {
  mkdirSync(INSTALL_DIR, { recursive: true });
  copyFileSync(process.execPath, INSTALLED_EXE);
  const exe = `"${INSTALLED_EXE}"`;
  setValue(UNINSTALL_KEY, 'DisplayName', 'espagent');
  setValue(UNINSTALL_KEY, 'DisplayVersion', version);
  setValue(UNINSTALL_KEY, 'Publisher', 'hdevlop');
  setValue(UNINSTALL_KEY, 'DisplayIcon', `${INSTALLED_EXE},0`);
  setValue(UNINSTALL_KEY, 'InstallLocation', INSTALL_DIR);
  setValue(UNINSTALL_KEY, 'UninstallString', `${exe} --uninstall`);
  setValue(UNINSTALL_KEY, 'NoModify', '1', 'REG_DWORD');
  setValue(UNINSTALL_KEY, 'NoRepair', '1', 'REG_DWORD');
  setValue(UNINSTALL_KEY, 'EstimatedSize', String(Math.round(statSync(INSTALLED_EXE).size / 1024)), 'REG_DWORD');
  setValue(PROTOCOL_KEY, undefined, 'URL:espagent');
  setValue(PROTOCOL_KEY, 'URL Protocol', '');
  setValue(`${PROTOCOL_KEY}\\DefaultIcon`, undefined, `${INSTALLED_EXE},0`);
  setValue(`${PROTOCOL_KEY}\\shell\\open\\command`, undefined, `${exe} "%1"`);
  // Paths travel in the environment, so nothing in them is read as PowerShell.
  Bun.spawnSync(
    [
      'powershell',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:ESPAGENT_LNK); ' +
        '$s.TargetPath = $env:ESPAGENT_EXE; $s.WorkingDirectory = $env:ESPAGENT_DIR; ' +
        '$s.IconLocation = "$($env:ESPAGENT_EXE),0"; ' +
        "$s.Description = 'Connects simulated ESP32 boards to your network'; $s.Save()",
    ],
    {
      env: { ...process.env, ESPAGENT_LNK: SHORTCUT, ESPAGENT_EXE: INSTALLED_EXE, ESPAGENT_DIR: INSTALL_DIR },
      stdout: 'ignore',
      stderr: 'ignore',
      windowsHide: true,
    },
  );
}

/** Removes everything install() added and, once this process has exited, the folder. */
export function uninstall(): void {
  reg(['delete', RUN_KEY, '/v', 'espagent', '/f']);
  reg(['delete', UNINSTALL_KEY, '/f']);
  reg(['delete', PROTOCOL_KEY, '/f']);
  rmSync(SHORTCUT, { force: true });
  rmSync(join(DATA_DIR, 'edge'), { recursive: true, force: true });
  // A running executable cannot delete itself: a cmd does it a moment later. Detached, or it
  // ends with this process (Bun.spawn's children do).
  spawn('cmd', ['/d', '/c', `ping -n 3 127.0.0.1 >nul & rmdir /s /q "${INSTALL_DIR}"`], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    windowsVerbatimArguments: true,
  }).unref();
}

export function setStartWithWindows(on: boolean): void {
  if (on) setValue(RUN_KEY, 'espagent', `"${INSTALLED_EXE}" --background`);
  else reg(['delete', RUN_KEY, '/v', 'espagent', '/f']);
}

/** Edge, which every Windows 10 and 11 has; undefined when it is not where it lives. */
export function findEdge(): string | undefined {
  const roots = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, LOCAL];
  for (const root of roots) {
    if (!root) continue;
    const path = join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
    if (existsSync(path)) return path;
  }
  return undefined;
}
