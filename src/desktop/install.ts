/**
 * Installing for the current user, without admin rights: the executable goes to
 * %LOCALAPPDATA%\Programs\KahrabaAgent, with a Start menu shortcut, an entry in Settings > Apps
 * (for uninstalling), the kahraba:// link, and (when chosen) a Run entry to start with Windows.
 * Registry changes go through reg.exe, the shortcut through PowerShell: both signed Windows tools.
 */
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { APP_NAME, LEGACY_NAME, LINK_SCHEME } from '../brand.js';

const LOCAL = process.env.LOCALAPPDATA ?? join(process.env.USERPROFILE ?? '.', 'AppData', 'Local');
/** Folders, the executable and registry keys: the app's name without its space. */
const KEY = APP_NAME.replace(/ /g, '');
export const INSTALL_DIR = join(LOCAL, 'Programs', KEY);
export const INSTALLED_EXE = join(INSTALL_DIR, `${KEY}.exe`);
/** The running instance's port and token, the Edge profile, the log. */
export const DATA_DIR = join(LOCAL, KEY);
const SHORTCUT = join(process.env.APPDATA ?? join(LOCAL, '..', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', `${APP_NAME}.lnk`);

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const UNINSTALL_KEY = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${KEY}`;
const PROTOCOL_KEY = `HKCU\\Software\\Classes\\${LINK_SCHEME}`;

/** Running as the compiled executable (not `bun src/desktop/main.ts`). */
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
  setValue(UNINSTALL_KEY, 'DisplayName', APP_NAME);
  setValue(UNINSTALL_KEY, 'DisplayVersion', version);
  setValue(UNINSTALL_KEY, 'Publisher', 'hdevlop');
  setValue(UNINSTALL_KEY, 'DisplayIcon', `${INSTALLED_EXE},0`);
  setValue(UNINSTALL_KEY, 'InstallLocation', INSTALL_DIR);
  setValue(UNINSTALL_KEY, 'UninstallString', `${exe} --uninstall`);
  setValue(UNINSTALL_KEY, 'NoModify', '1', 'REG_DWORD');
  setValue(UNINSTALL_KEY, 'NoRepair', '1', 'REG_DWORD');
  setValue(UNINSTALL_KEY, 'EstimatedSize', String(Math.round(statSync(INSTALLED_EXE).size / 1024)), 'REG_DWORD');
  setValue(PROTOCOL_KEY, undefined, `URL:${APP_NAME}`);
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
      '$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:AGENT_LNK); ' +
        '$s.TargetPath = $env:AGENT_EXE; $s.WorkingDirectory = $env:AGENT_DIR; ' +
        '$s.IconLocation = "$($env:AGENT_EXE),0"; ' +
        "$s.Description = 'Connects circuits simulated in KahrabaLab to this computer'; $s.Save()",
    ],
    {
      env: { ...process.env, AGENT_LNK: SHORTCUT, AGENT_EXE: INSTALLED_EXE, AGENT_DIR: INSTALL_DIR },
      stdout: 'ignore',
      stderr: 'ignore',
      windowsHide: true,
    },
  );
}

/** Removes everything install() added and, once this process has exited, the folder. */
export function uninstall(): void {
  reg(['delete', RUN_KEY, '/v', KEY, '/f']);
  reg(['delete', UNINSTALL_KEY, '/f']);
  reg(['delete', PROTOCOL_KEY, '/f']);
  rmSync(SHORTCUT, { force: true });
  rmSync(join(DATA_DIR, 'edge'), { recursive: true, force: true });
  rmSync(join(DATA_DIR, 'chrome'), { recursive: true, force: true });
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
  if (on) setValue(RUN_KEY, KEY, `"${INSTALLED_EXE}" --background`);
  else reg(['delete', RUN_KEY, '/v', KEY, '/f']);
}

const LEGACY_EXE = join(LOCAL, 'Programs', LEGACY_NAME, `${LEGACY_NAME}.exe`);

/**
 * Removes espagent, this agent under its former name, when it is installed: its own uninstaller
 * stops it first, so it lets go of the port, and takes its shortcut, link and Run entry. Its
 * allowed pages stay in its folder for adoptLegacyConfig. Returns whether it was there.
 */
export function removeLegacy(): boolean {
  if (!existsSync(LEGACY_EXE)) return false;
  Bun.spawnSync([LEGACY_EXE, '--uninstall', '--quiet'], { stdout: 'ignore', stderr: 'ignore', windowsHide: true });
  rmSync(join(LOCAL, LEGACY_NAME), { recursive: true, force: true });
  return true;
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
