/**
 * KahrabaLab for Windows: the simulator in a window of its own, with Kahraba Agent running
 * inside the app (on Electron's Node) instead of as a separate tray program.
 *
 *   KahrabaLab.exe                  open the window
 *   KahrabaLab.exe --background     start in the tray only (what Start with Windows runs)
 *   KahrabaLab.exe kahraba://start  from a page's link in a browser: make sure the agent runs
 *   KahrabaLab.exe kahraba://open   the same, and show the window
 *
 * KAHRABALAB_URL=http://localhost:3000 points the window at another KahrabaLab (development).
 */
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  nativeImage,
  session,
  shell,
  Tray,
  type MenuItemConstructorOptions,
  type NativeImage,
  type WebContents,
} from 'electron';
import { Agent, type AppWindowRequest } from '../../src/agent.js';
import { LAB_NAME, LAB_PATH, LAB_URL, LINK_SCHEME } from '../../src/brand.js';
import { adoptLegacyConfig, CONFIG_PATH, ConfigStore, normalizeOrigin, type Settings } from '../../src/config.js';
import { DEFAULT_PORT } from '../../src/protocol.js';
import { version as agentVersion } from '../../package.json';
import { version } from '../package.json';
import { startUpdates } from './update.js';

const LAB_ORIGIN = normalizeOrigin(process.env.KAHRABALAB_URL ?? '') ?? LAB_URL;
const START_URL = new URL(LAB_PATH, LAB_ORIGIN).href;
const LOCAL = process.env.LOCALAPPDATA ?? join(app.getPath('home'), 'AppData', 'Local');
/** The separate Kahraba Agent's running instance, which this app asks to step aside. */
const OLD_AGENT_INSTANCE = join(LOCAL, 'KahrabaAgent', 'instance.json');
/** The separate Kahraba Agent, installed: the installed app replaces it. */
const OLD_AGENT_EXE = join(LOCAL, 'Programs', 'KahrabaAgent', 'KahrabaAgent.exe');
/** Start with Windows' entry in the registry's Run key (build/installer.nsh removes it too). */
const LOGIN_ITEM = 'KahrabaLab';

const args = process.argv.slice(1);
const background = args.includes('--background');
const LOG_FILE = join(app.getPath('userData'), 'kahrabalab.log');

function writeLog(line: string): void {
  try {
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // The log is a convenience.
  }
}

/** A kahraba:// link among the arguments: 'open' shows the window, 'start' only runs. */
function linkAction(argv: readonly string[]): 'open' | 'start' | undefined {
  const link = argv.find((arg) => arg.toLowerCase().startsWith(`${LINK_SCHEME}://`));
  if (!link) return undefined;
  return link.toLowerCase().startsWith(`${LINK_SCHEME}://open`) ? 'open' : 'start';
}

const isLab = (origin: string | undefined) => !!origin && normalizeOrigin(origin) === LAB_ORIGIN;
const originOf = (url: string) => normalizeOrigin(url);

// ---- One app at a time: a second start hands its arguments over and leaves

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    const action = linkAction(argv);
    if (action === 'start') return;
    if (argv.includes('--background')) return;
    showWindow();
  });
  app.whenReady().then(start, (error: Error) => {
    dialog.showErrorBox(LAB_NAME, `${LAB_NAME} could not start:\n${error.message}`);
    app.exit(1);
  });
}

// ---- The agent

let agent: Agent | undefined;
let config: ConfigStore;

async function startAgent(): Promise<void> {
  adoptLegacyConfig();
  config = new ConfigStore(CONFIG_PATH);
  // The app's own page needs no pairing: it is the app.
  config.approve(LAB_ORIGIN);
  const settings = config.settings();
  const created = new Agent({
    port: DEFAULT_PORT,
    config,
    version: agentVersion,
    allowLoopback: settings.allowLoopback,
    allowLan: settings.allowLan,
    allowSerial: settings.allowSerial,
    mqtt: settings.allowMqtt,
    log: writeLog,
    onPairingCode: (origin, code) => void askToPair(origin, code),
    openApp: openAppWindow,
  });
  created.onChange = () => updateTray();
  for (let attempt = 0; ; attempt++) {
    try {
      agent = await created.listen();
      writeLog(`agent ${agentVersion} on port ${agent.port}`);
      return;
    } catch (error) {
      if ((error as { code?: string }).code !== 'EADDRINUSE' || attempt > 0) throw error;
      // Most likely the separate Kahraba Agent: this app does its work now.
      await stopOldAgent();
    }
  }
}

/** Asks the separate Kahraba Agent to quit, and waits until it lets go of the port. */
async function stopOldAgent(): Promise<void> {
  let instance: { port: number; token: string };
  try {
    instance = JSON.parse(readFileSync(OLD_AGENT_INSTANCE, 'utf8')) as { port: number; token: string };
  } catch {
    return;
  }
  const base = `http://127.0.0.1:${instance.port}`;
  try {
    await fetch(`${base}/ui/instance?k=${encodeURIComponent(instance.token)}&action=quit`, { signal: AbortSignal.timeout(1500) });
  } catch {
    return;
  }
  writeLog('asked Kahraba Agent to quit');
  for (let i = 0; i < 50; i++) {
    try {
      await fetch(`${base}/`, { signal: AbortSignal.timeout(200) });
      await new Promise((resolve) => setTimeout(resolve, 100));
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return;
    }
  }
}

/**
 * Uninstalls the separate Kahraba Agent, once, when the installed app first runs: the app does
 * its work now, and two would fight over the port and the kahraba:// link. Its uninstaller stops
 * it first; its allowed pages and settings stay in ~/.kahraba-agent, which this app reads.
 */
async function removeOldAgent(): Promise<void> {
  if (!app.isPackaged || !existsSync(OLD_AGENT_EXE)) return;
  writeLog('removing the separate Kahraba Agent');
  await new Promise<void>((resolve) => {
    const child = spawn(OLD_AGENT_EXE, ['--uninstall', '--quiet'], { stdio: 'ignore', windowsHide: true });
    const timer = setTimeout(() => {
      child.kill();
      resolve();
    }, 20_000);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    child.once('exit', done);
    child.once('error', (error) => {
      writeLog(`could not remove Kahraba Agent: ${error.message}`);
      done();
    });
  });
}

/** Another page (in a browser) asks to use the agent: Allow or Deny here, no code to type. */
async function askToPair(origin: string, code: string): Promise<void> {
  const owner = mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() ? mainWindow : undefined;
  const options = {
    type: 'question' as const,
    title: LAB_NAME,
    message: `${origin.replace(/^https?:\/\//, '')} asks to connect to this computer through ${LAB_NAME}.`,
    detail: `If that is your page, allow it: its simulated circuits can then use your WiFi, COM ports and the MQTT broker.\n\nIts code is ${code}.`,
    buttons: ['Allow', 'Deny'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  };
  const { response } = owner ? await dialog.showMessageBox(owner, options) : await dialog.showMessageBox(options);
  const waiting = agent?.snapshot().sessions.find((s) => s.origin === origin && s.state === 'pairing' && s.code === code);
  if (!waiting || !agent) return;
  if (response === 0) agent.approve(waiting.id);
  else agent.deny(waiting.id);
}

/** A page asked the agent for its app window: in this app, that is the window itself. */
async function openAppWindow(request: AppWindowRequest): Promise<{ shortcut: boolean }> {
  if (isLab(request.origin)) {
    showWindow();
    if (mainWindow?.webContents.getURL() !== request.url) await mainWindow?.loadURL(request.url);
  } else {
    await shell.openExternal(request.url);
  }
  return { shortcut: false };
}

function applySetting(key: Exclude<keyof Settings, 'startWithWindows'>, value: boolean): void {
  config.setSetting(key, value);
  if (!agent) return;
  if (key === 'allowLan') agent.allowLan = value;
  if (key === 'allowLoopback') agent.allowLoopback = value;
  if (key === 'allowSerial') agent.allowSerial = value;
  if (key === 'allowMqtt') agent.setMqtt(value);
}

// ---- The window

let mainWindow: BrowserWindow | undefined;
let quitting = false;

function showWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return;
  }
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: LAB_NAME,
    icon: appIcon(),
    autoHideMenuBar: true,
    backgroundColor: '#f7f3ea',
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false },
  });
  mainWindow.setMenu(null);
  guard(mainWindow.webContents);
  mainWindow.once('ready-to-show', () => {
    mainWindow?.maximize();
    mainWindow?.show();
  });
  mainWindow.on('closed', () => {
    mainWindow = undefined;
    // Started with Windows, it stays in the tray; opened by hand, closing the window quits.
    if (!background) quit();
  });
  void mainWindow.loadURL(START_URL);
}

/**
 * Keeps the window on KahrabaLab: other sites open in the person's browser. KahrabaLab's own
 * links that open a new tab get a window of their own.
 */
function guard(contents: WebContents): void {
  contents.on('will-navigate', (event, url) => {
    if (isLab(originOf(url))) return;
    event.preventDefault();
    void openOutside(url);
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (isLab(originOf(url))) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: { icon: appIcon(), autoHideMenuBar: true, webPreferences: { contextIsolation: true, sandbox: true } },
      };
    }
    void openOutside(url);
    return { action: 'deny' };
  });
  contents.on('did-create-window', (child) => {
    child.setMenu(null);
    guard(child.webContents);
  });
}

async function openOutside(url: string): Promise<void> {
  // Only web links: no file:// or other programs' schemes from a page.
  if (!/^https?:\/\//i.test(url)) return;
  await shell.openExternal(url);
}

let iconImage: NativeImage | undefined;
function appIcon(): NativeImage {
  return (iconImage ??= nativeImage.createFromPath(join(__dirname, 'icon.ico')));
}

// ---- Web Serial, for uploading to a real board and the serial monitor

function allowSerial(): void {
  const ses = session.defaultSession;
  ses.setPermissionCheckHandler((_contents, permission, origin) => (permission === 'serial' ? isLab(origin) : true));
  ses.setDevicePermissionHandler((details) => (details.deviceType === 'serial' ? isLab(details.origin) : false));
  // The page's navigator.serial.requestPort(): Electron leaves the chooser to the app.
  ses.on('select-serial-port', (event, ports, contents, callback) => {
    event.preventDefault();
    const owner = BrowserWindow.fromWebContents(contents) ?? mainWindow;
    void (async () => {
      if (!ports.length) {
        const options = {
          type: 'info' as const,
          title: LAB_NAME,
          message: 'No serial port found.',
          detail: 'Plug the board in with its USB cable, wait a moment, and try again. A board that does not show up may need its USB driver (CH340 for many clones).',
        };
        if (owner) await dialog.showMessageBox(owner, options);
        else await dialog.showMessageBox(options);
        return callback('');
      }
      const names = ports.map((port) => (port.displayName && port.displayName !== port.portName ? `${port.displayName} (${port.portName})` : port.portName));
      const options = {
        type: 'question' as const,
        title: LAB_NAME,
        message: 'Which port is the board on?',
        buttons: [...names, 'Cancel'],
        cancelId: names.length,
        noLink: true,
      };
      const { response } = owner ? await dialog.showMessageBox(owner, options) : await dialog.showMessageBox(options);
      callback(ports[response]?.portId ?? '');
    })();
  });
}

// ---- The tray

let tray: Tray | undefined;

function updateTray(): void {
  if (!tray) return;
  const settings = config.settings();
  const pages = agent ? agent.snapshot().sessions.filter((s) => s.state === 'ready').length : 0;
  tray.setToolTip(agent ? `${LAB_NAME}: ${pages === 1 ? '1 page' : `${pages} pages`} connected` : `${LAB_NAME}: the agent is not running`);
  const toggle = (label: string, key: Exclude<keyof Settings, 'startWithWindows'>): MenuItemConstructorOptions => ({
    label,
    type: 'checkbox',
    checked: settings[key],
    click: (item) => {
      applySetting(key, item.checked);
      updateTray();
    },
  });
  const startWithWindows = settings.startWithWindows;
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: `Open ${LAB_NAME}`, click: () => showWindow() },
      { type: 'separator' },
      toggle('Phones and other computers can open ESP pages', 'allowLan'),
      toggle('Pages can use COM ports', 'allowSerial'),
      toggle('MQTT broker (broker.kahraba)', 'allowMqtt'),
      toggle('Sketches can reach this computer (localhost)', 'allowLoopback'),
      {
        label: 'Start with Windows',
        type: 'checkbox',
        checked: startWithWindows,
        enabled: app.isPackaged,
        click: (item) => {
          config.setSetting('startWithWindows', item.checked);
          applyStartWithWindows();
          updateTray();
        },
      },
      { type: 'separator' },
      { label: `${LAB_NAME} ${version}`, enabled: false },
      { label: 'Quit', click: () => quit() },
    ]),
  );
}

/**
 * Start with Windows, as the settings file keeps it: written again at each start, so the Run
 * entry follows the app when an update moves it, and comes back if something removed it.
 */
function applyStartWithWindows(): void {
  if (!app.isPackaged) return;
  app.setLoginItemSettings({ openAtLogin: config.settings().startWithWindows, args: ['--background'], name: LOGIN_ITEM });
}

// ---- Start and quit

async function start(): Promise<void> {
  mkdirSync(app.getPath('userData'), { recursive: true });
  try {
    if (statSync(LOG_FILE).size > 1_000_000) rmSync(LOG_FILE);
  } catch {
    // No log yet.
  }
  writeLog(`${LAB_NAME} ${version} starting (${LAB_ORIGIN})`);
  await removeOldAgent();
  // After removing the old agent, whose uninstaller takes the link away.
  if (app.isPackaged) app.setAsDefaultProtocolClient(LINK_SCHEME);
  // The site can tell it runs in the app (and hide what only a browser needs).
  session.defaultSession.setUserAgent(`${session.defaultSession.getUserAgent()} KahrabaLabDesktop/${version}`);
  allowSerial();

  tray = new Tray(appIcon());
  tray.on('click', () => showWindow());
  try {
    await startAgent();
  } catch (error) {
    writeLog(`agent could not start: ${(error as Error).message}`);
    const busy = (error as { code?: string }).code === 'EADDRINUSE';
    dialog.showErrorBox(
      LAB_NAME,
      busy
        ? `Port ${DEFAULT_PORT} is used by another program, so ${LAB_NAME} cannot reach WiFi, COM ports or MQTT for your circuits. The simulator still works.`
        : `${LAB_NAME} could not connect to this computer:\n${(error as Error).message}\nThe simulator still works.`,
    );
  }
  applyStartWithWindows();
  updateTray();
  if (!background || linkAction(args) === 'open') showWindow();
  startUpdates({ log: writeLog, window: () => mainWindow });
}

function quit(): void {
  if (quitting) return;
  quitting = true;
  writeLog('quitting');
  tray?.destroy();
  tray = undefined;
  const stopped = agent?.stop() ?? Promise.resolve();
  // app.quit(), not exit(): an update waiting to install does so on the 'quit' event.
  void Promise.race([stopped, new Promise((resolve) => setTimeout(resolve, 1500))]).then(() => app.quit());
}

app.on('window-all-closed', () => {
  // The tray keeps the app (and the agent) running; quit() ends it.
});
app.on('before-quit', (event) => {
  if (quitting) return;
  event.preventDefault();
  quit();
});
