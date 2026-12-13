/**
 * KahrabaAgent.exe: the agent in the tray, with a window (Edge in app mode, showing a page the
 * agent serves). The first run from anywhere else installs it for the current user.
 *
 *   KahrabaAgent.exe                 open the window (starting the agent if needed)
 *   KahrabaAgent.exe --background    start in the tray (what Start with Windows runs)
 *   KahrabaAgent.exe kahraba://...   from a page's link: start, or open with kahraba://open
 *   KahrabaAgent.exe --quit          stop the running agent
 *   KahrabaAgent.exe --uninstall     remove it (Settings > Apps runs this)
 *   KahrabaAgent.exe --portable      run from here, without installing
 *   KahrabaAgent.exe --quiet         no message boxes (with --uninstall, for scripts)
 *
 * Installing also removes espagent, its former name, and keeps the pages it allowed.
 */
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ServerWebSocket } from 'bun';
import { version } from '../../package.json';
import { Agent, type ExtensionData } from '../agent.js';
import { APP_NAME, COMMAND, LAB_ICON, LAB_NAME, LAB_PATH, LAB_URL, LINK_SCHEME } from '../brand.js';
import { adoptLegacyConfig, CONFIG_PATH, ConfigStore, type Settings } from '../config.js';
import { DEFAULT_PORT, type ScannedNetwork } from '../protocol.js';
import { findChrome, openAppWindow } from './app-window.js';
import type { TrayStatus } from './icons.js';
import {
  DATA_DIR,
  findEdge,
  install,
  INSTALLED_EXE,
  isCompiled,
  isInstalledCopy,
  removeLegacy,
  setStartWithWindows,
  uninstall,
} from './install.js';
import type { FromTray, ToTray } from './tray-protocol.js';
import { checkForUpdate, cleanUpdates, downloadUpdate, runUpdate, type Update } from './update.js';
import ui from './ui/index.html';
import type { UiCommand, UiState } from './ui-protocol.js';
import { messageBox as showMessage } from './win32.js';

/** --quiet: no message boxes (scripted installs and uninstalls). */
function messageBox(text: string, error = false): void {
  if (process.argv.includes('--quiet')) writeLog(text.replace(/\n/g, ' '));
  else showMessage(text, error);
}

type Action = 'open' | 'start' | 'background' | 'quit';

const WINDOW_TITLE = APP_NAME;
const INSTANCE_FILE = join(DATA_DIR, 'instance.json');
const LOG_FILE = join(DATA_DIR, `${COMMAND}.log`);

const args = process.argv.slice(2);
const portable = args.includes('--portable') || !isCompiled();

function actionFrom(argv: string[]): Action {
  if (argv.includes('--quit')) return 'quit';
  if (argv.includes('--background')) return 'background';
  const link = argv.find((arg) => arg.toLowerCase().startsWith(`${LINK_SCHEME}://`));
  if (link) return link.toLowerCase().startsWith(`${LINK_SCHEME}://open`) ? 'open' : 'start';
  return 'open';
}

function writeLog(line: string): void {
  try {
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // The log is a convenience.
  }
}

/** Asks an agent that already runs to do `action`; false when none answers. */
async function askRunning(action: Action): Promise<boolean> {
  let instance: { port: number; token: string };
  try {
    instance = JSON.parse(readFileSync(INSTANCE_FILE, 'utf8')) as { port: number; token: string };
  } catch {
    return false;
  }
  const url = `http://127.0.0.1:${instance.port}/ui/instance?k=${encodeURIComponent(instance.token)}&action=${action}`;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return false;
  } catch {
    return false;
  }
  if (action === 'quit') {
    // Wait for it to let go of the port (and of its executable, when installing over it).
    for (let i = 0; i < 50; i++) {
      try {
        await fetch(`http://127.0.0.1:${instance.port}/`, { signal: AbortSignal.timeout(200) });
        await Bun.sleep(100);
      } catch {
        await Bun.sleep(300);
        break;
      }
    }
  }
  return true;
}

// ---- Before starting: uninstall, install, or hand over to the running one

mkdirSync(DATA_DIR, { recursive: true });
try {
  if (statSync(LOG_FILE).size > 1_000_000) rmSync(LOG_FILE);
} catch {
  // No log yet.
}

if (args.includes('--uninstall')) {
  await askRunning('quit');
  uninstall();
  messageBox(`${APP_NAME} was removed. Your list of allowed pages stays in .${COMMAND} in your user folder.`);
  process.exit(0);
}

if (!portable && !isInstalledCopy()) {
  await askRunning('quit');
  if (removeLegacy()) writeLog('removed espagent, the former name');
  try {
    install(version);
  } catch (error) {
    messageBox(`${APP_NAME} could not be installed:\n${(error as Error).message}`, true);
    process.exit(1);
  }
  spawn(INSTALLED_EXE, args, { detached: true, stdio: 'ignore', windowsHide: false }).unref();
  process.exit(0);
}

const action = actionFrom(args);
if (await askRunning(action)) process.exit(0);
if (action === 'quit') process.exit(0);

// ---- The agent

adoptLegacyConfig();
const config = new ConfigStore(CONFIG_PATH);
const token = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString('hex');
const uiSockets = new Set<ServerWebSocket<ExtensionData>>();
let wifi: UiState['wifi'] = { networks: [] as ScannedNetwork[], scanning: false };
let quitting = false;

const agent = new Agent({
  port: DEFAULT_PORT,
  config,
  version,
  allowLoopback: config.settings().allowLoopback,
  allowLan: config.settings().allowLan,
  allowSerial: config.settings().allowSerial,
  mqtt: config.settings().allowMqtt,
  log: writeLog,
  // The window shows the code; nothing to print.
  onPairingCode: () => {},
  openApp: openAppWindow,
  extension: {
    routes: { '/ui/': ui },
    fetch(request, upgrade) {
      const url = new URL(request.url);
      if (url.pathname === '/ui/ws') {
        // Only the window: it comes from this server, and carries this run's token.
        const fromWindow = request.headers.get('origin') === `http://127.0.0.1:${agent.port}`;
        if (!fromWindow || url.searchParams.get('k') !== token) return new Response('Forbidden', { status: 403 });
        return upgrade(null) ? undefined : new Response('Expected a WebSocket.', { status: 426 });
      }
      if (url.pathname === '/ui/instance') {
        if (url.searchParams.get('k') !== token) return new Response('Forbidden', { status: 403 });
        setTimeout(() => perform(url.searchParams.get('action') as Action), 0);
        return new Response('ok');
      }
      return undefined;
    },
    open(ws) {
      uiSockets.add(ws);
      ws.send(JSON.stringify(uiState()));
    },
    message(_ws, message) {
      try {
        command(JSON.parse(String(message)) as UiCommand);
      } catch (error) {
        writeLog(`bad window command: ${(error as Error).message}`);
      }
    },
    close(ws) {
      uiSockets.delete(ws);
    },
  },
});

try {
  agent.start();
} catch (error) {
  const code = (error as { code?: string }).code;
  // Two launched at once (a double click on a slow first start): the other one won the port.
  if (code === 'EADDRINUSE') {
    for (let i = 0; i < 10; i++) {
      await Bun.sleep(500);
      if (await askRunning(action)) process.exit(0);
    }
  }
  messageBox(
    code === 'EADDRINUSE'
      ? `Port ${DEFAULT_PORT} is used by another program, so ${APP_NAME} cannot start.`
      : `${APP_NAME} could not start:\n${(error as Error).message}`,
    true,
  );
  process.exit(1);
}
writeFileSync(INSTANCE_FILE, JSON.stringify({ pid: process.pid, port: agent.port, token }));
writeLog(`${COMMAND} ${version} started on port ${agent.port}`);
if (isInstalledCopy() && config.settings().startWithWindows) setStartWithWindows(true);

function uiState(): UiState {
  return {
    version,
    port: agent.port,
    ...agent.snapshot(),
    approved: config.origins(),
    settings: { ...config.settings() },
    wifi,
    installed: isInstalledCopy(),
    ...(update ? { update: update.view } : {}),
  };
}

// ---- Updates: looked for at start, each time the window opens and daily, installed when
// the person clicks Update

const UPDATE_FIRST_CHECK_MS = 10_000;
const UPDATE_CHECK_EVERY_MS = 24 * 60 * 60_000;
// Only the installed copy updates itself: a portable or development run stays as it is.
const updates = isInstalledCopy();
let update: { found: Update; view: NonNullable<UiState['update']> } | undefined;
let checking = false;

async function lookForUpdate(): Promise<void> {
  if (!updates || checking) return;
  checking = true;
  let found: Update | undefined;
  try {
    found = await checkForUpdate(version);
  } catch (error) {
    writeLog(`update check: ${(error as Error).message}`);
    return;
  } finally {
    checking = false;
  }
  if (!found || found.version === update?.found.version || update?.view.state === 'downloading') return;
  update = { found, view: { version: found.version, state: 'available' } };
  agent.record(`${APP_NAME} ${found.version} is out.`);
  toTray({ type: 'balloon', title: `${APP_NAME} ${found.version} is out`, text: 'Open it and click Update.' });
  broadcast();
}

async function installUpdate(): Promise<void> {
  if (!update || update.view.state === 'downloading') return;
  const { found } = update;
  update = { found, view: { version: found.version, state: 'downloading' } };
  broadcast();
  try {
    const path = await downloadUpdate(found);
    writeLog(`installing ${found.version}`);
    // The new copy installs itself over this one, asking this one to quit first.
    await runUpdate(path);
  } catch (error) {
    update = { found, view: { version: found.version, state: 'failed', error: (error as Error).message } };
    agent.record(`The update failed: ${(error as Error).message}`, { level: 'warning' });
    broadcast();
  }
}

if (updates) {
  // What an earlier update downloaded, once it has finished installing.
  setTimeout(() => {
    try {
      cleanUpdates();
    } catch {
      // Still in use: the next start takes it.
    }
  }, 30_000).unref();
  setTimeout(() => void lookForUpdate(), UPDATE_FIRST_CHECK_MS).unref();
  setInterval(() => void lookForUpdate(), UPDATE_CHECK_EVERY_MS).unref();
}

let broadcastTimer: ReturnType<typeof setTimeout> | undefined;
function broadcast(): void {
  broadcastTimer ??= setTimeout(() => {
    broadcastTimer = undefined;
    const text = JSON.stringify(uiState());
    for (const ws of uiSockets) ws.send(text);
  }, 80);
}

function scan(): void {
  if (wifi.scanning) return;
  wifi = { ...wifi, scanning: true };
  broadcast();
  agent.scan().then(
    (networks) => (wifi = { networks, scanning: false }),
    (error: Error) => (wifi = { networks: [], scanning: false, error: error.message }),
  ).finally(broadcast);
}

// ---- The tray and the window

const tray = new Worker(new URL('./tray-worker.ts', import.meta.url).href);
const toTray = (message: ToTray) => tray.postMessage(message);
let trayReady = false;
let pendingOpen = action === 'open';
let toldAboutTray = false;

function launchWindow(): void {
  const url = `http://127.0.0.1:${agent.port}/ui/?k=${token}`;
  // Edge, or Chrome where Edge was removed (Windows LTSC, IoT): both make the same windows.
  const edge = findEdge();
  const browser = edge ? { exe: edge, profile: 'edge' } : { exe: findChrome(), profile: 'chrome' };
  if (!browser.exe) {
    // The default browser, without the tray behaviour. Not explorer.exe, which opens
    // Documents instead on some Windows builds.
    spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore' }).unref();
    return;
  }
  spawn(
    browser.exe,
    [
      `--app=${url}`,
      `--user-data-dir=${join(DATA_DIR, browser.profile)}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=360,480',
    ],
    { detached: true, stdio: 'ignore' },
  ).unref();
  toTray({ type: 'watch', title: WINDOW_TITLE });
}

function openWindow(): void {
  // Opening the window (from the tray, or by starting the agent again) looks for an update
  // too, so a new release shows without waiting for the daily look.
  void lookForUpdate();
  if (!trayReady) {
    pendingOpen = true;
    return;
  }
  toTray({ type: 'show', title: WINDOW_TITLE });
}

tray.onmessage = (event: MessageEvent<FromTray>) => {
  const message = event.data;
  switch (message.type) {
    case 'ready':
      trayReady = true;
      updateTray();
      if (pendingOpen) openWindow();
      return;
    case 'open':
      return openWindow();
    case 'open-lab':
      return openLab();
    case 'quit':
      return void quit();
    case 'need-launch':
      return launchWindow();
    case 'window':
      if (message.state === 'shown') scan();
      if (message.state === 'tray' && !toldAboutTray) {
        toldAboutTray = true;
        toTray({ type: 'balloon', title: `${APP_NAME} is still running`, text: 'Click its icon here to open it again.' });
      }
      return;
    case 'error':
      writeLog(`tray: ${message.message}`);
      return;
    case 'stopped':
      return;
  }
};

let lastTray = '';
const seenRequests = new Set<number>();
function updateTray(): void {
  const { sessions } = agent.snapshot();
  const asking = sessions.filter((s) => s.state === 'pairing');
  const ready = new Set(sessions.filter((s) => s.state === 'ready').map((s) => s.origin)).size;
  const status: TrayStatus = asking.length ? 'pairing' : ready ? 'ready' : 'idle';
  const tip = asking.length
    ? `${APP_NAME}: ${asking.length} page${asking.length === 1 ? '' : 's'} asking to connect`
    : ready
      ? `${APP_NAME}: ${ready} page${ready === 1 ? '' : 's'} connected`
      : `${APP_NAME}: waiting for a page`;
  // A page asking to pair: the window opens with Allow and the code.
  for (const session of asking) {
    if (seenRequests.has(session.id)) continue;
    seenRequests.add(session.id);
    openWindow();
  }
  if (trayReady && `${status}${tip}` !== lastTray) {
    lastTray = `${status}${tip}`;
    toTray({ type: 'status', status, tip });
  }
}

agent.onChange = () => {
  updateTray();
  broadcast();
};

// ---- What the window and other instances ask

/**
 * KahrabaLab in its fast window (no extensions), the same window its desktop shortcut opens;
 * the agent's own window goes to the tray, out of the way.
 */
function openLab(): void {
  // With its desktop shortcut, made again each time, so a deleted one comes back.
  const lab = { url: new URL(LAB_PATH, LAB_URL).href, origin: LAB_URL, shortcut: LAB_NAME, icon: new URL(LAB_ICON, LAB_URL).href };
  openAppWindow(lab).then(
    ({ shortcut }) => {
      agent.record(shortcut ? `Opened ${LAB_NAME}; its shortcut is on your desktop.` : `Opened ${LAB_NAME}.`);
      toTray({ type: 'close-window' });
    },
    (error: Error) => agent.record(`${LAB_NAME} could not open: ${error.message}`, { level: 'warning' }),
  );
}

function perform(requested: Action): void {
  if (requested === 'open') openWindow();
  else if (requested === 'quit') void quit();
}

function command(message: UiCommand): void {
  switch (message.cmd) {
    case 'approve':
      return agent.approve(message.session);
    case 'deny':
      return agent.deny(message.session);
    case 'revoke':
      agent.revoke(message.origin);
      return broadcast();
    case 'rescan':
      return scan();
    case 'open-lab':
      return openLab();
    case 'update':
      return void installUpdate();
    case 'setting':
      return applySetting(message.key, message.value);
    case 'hide':
      return toTray({ type: 'close-window' });
    case 'quit':
      return void quit();
  }
}

function applySetting(key: keyof Settings, value: boolean): void {
  if (typeof value !== 'boolean' || !(key in config.settings())) return;
  if (key === 'startWithWindows') {
    if (!isInstalledCopy()) return broadcast();
    setStartWithWindows(value);
  }
  config.setSetting(key, value);
  if (key === 'allowLan') agent.allowLan = value;
  if (key === 'allowLoopback') agent.allowLoopback = value;
  if (key === 'allowSerial') agent.allowSerial = value;
  if (key === 'allowMqtt') agent.setMqtt(value);
  const names: Record<keyof Settings, string> = {
    startWithWindows: 'Start with Windows',
    allowLan: 'Network access for ESP pages',
    allowLoopback: 'Localhost access',
    allowSerial: 'COM ports for pages',
    allowMqtt: 'MQTT broker',
  };
  agent.record(`${names[key]} ${value ? 'on' : 'off'}.`);
}

async function quit(): Promise<void> {
  if (quitting) return;
  quitting = true;
  writeLog('quitting');
  const stopped = new Promise<void>((resolve) => {
    tray.addEventListener('message', (event: MessageEvent<FromTray>) => event.data.type === 'stopped' && resolve());
    setTimeout(resolve, 1500);
  });
  toTray({ type: 'quit' });
  await stopped;
  await agent.stop();
  rmSync(INSTANCE_FILE, { force: true });
  process.exit(0);
}

process.on('SIGINT', () => void quit());
scan();
