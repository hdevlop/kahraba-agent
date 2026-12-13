/**
 * The tray icon and the window watcher, on a thread of their own: Win32 windows belong to the
 * thread that made them, and the right-click menu blocks its thread while open, which must
 * not stall the agent's connections on the main thread.
 */
import { FFIType, JSCallback } from 'bun:ffi';
import { APP_NAME, LAB_NAME } from '../brand.js';
import { drawIcon, type TrayStatus } from './icons.js';
import type { FromTray, ToTray } from './tray-protocol.js';
import {
  createIcon,
  HWND_NOTOPMOST,
  HWND_TOPMOST,
  kernel32,
  MF_GRAYED,
  MF_SEPARATOR,
  MF_STRING,
  PER_MONITOR_AWARE_V2,
  PM_REMOVE,
  ptr,
  rect,
  SM_CXSMICON,
  SPI_GETWORKAREA,
  SW_RESTORE,
  SW_SHOWNORMAL,
  SWP_NOMOVE,
  SWP_NOSIZE,
  SWP_NOZORDER,
  TPM_RETURNCMD,
  TPM_RIGHTBUTTON,
  tray,
  user32,
  wide,
  WM_APP,
  WM_CLOSE,
  WM_CONTEXTMENU,
  WM_LBUTTONUP,
  WM_RBUTTONUP,
} from './win32.js';

declare const self: Worker;

const CALLBACK = WM_APP + 1;
const BROWSER_CLASS = wide('Chrome_WidgetWin_1');
const FIND_TIMEOUT_MS = 15_000;
const MENU_OPEN = 1;
const MENU_QUIT = 2;
const MENU_LAB = 3;

const post = (message: FromTray) => self.postMessage(message);
const u = user32.symbols;

u.SetProcessDpiAwarenessContext(PER_MONITOR_AWARE_V2);
const size = u.GetSystemMetricsForDpi(SM_CXSMICON, u.GetDpiForSystem()) || 16;
const icons: Record<TrayStatus | 'plain', number> = {
  idle: createIcon(drawIcon(size, 'idle'), size),
  ready: createIcon(drawIcon(size, 'ready'), size),
  pairing: createIcon(drawIcon(size, 'pairing'), size),
  plain: createIcon(drawIcon(size), size),
};

let status: TrayStatus = 'idle';
let tip = APP_NAME;
let blink = false;
let taskbarCreated = 0;

function showMenu(hwnd: number): void {
  const menu = u.CreatePopupMenu();
  u.AppendMenuW(menu, MF_STRING | MF_GRAYED, 0, wide(tip.split('\n')[0] ?? APP_NAME));
  u.AppendMenuW(menu, MF_SEPARATOR, 0, null);
  u.AppendMenuW(menu, MF_STRING, MENU_LAB, wide(`Open ${LAB_NAME}`));
  u.AppendMenuW(menu, MF_STRING, MENU_OPEN, wide(`Open ${APP_NAME}`));
  u.AppendMenuW(menu, MF_SEPARATOR, 0, null);
  u.AppendMenuW(menu, MF_STRING, MENU_QUIT, wide('Quit'));
  const point = new Int32Array(2);
  u.GetCursorPos(point);
  // Without the foreground, the menu would not close when clicking elsewhere.
  u.SetForegroundWindow(hwnd);
  const chosen = u.TrackPopupMenu(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON, point[0]!, point[1]!, 0, hwnd, 0);
  u.PostMessageW(hwnd, 0, 0, 0);
  u.DestroyMenu(menu);
  if (chosen === MENU_LAB) post({ type: 'open-lab' });
  if (chosen === MENU_OPEN) post({ type: 'open' });
  if (chosen === MENU_QUIT) post({ type: 'quit' });
}

const windowProc = new JSCallback(
  (hwnd: number | bigint, message: number, wParam: number | bigint, lParam: number | bigint) => {
    if (message === CALLBACK) {
      const event = Number(BigInt(lParam) & 0xffffn);
      // Not NIN_BALLOONUSERCLICK: Windows 11 sends it as soon as a notification shows.
      if (event === WM_LBUTTONUP) post({ type: 'open' });
      else if (event === WM_RBUTTONUP || event === WM_CONTEXTMENU) showMenu(Number(hwnd));
      return 0;
    }
    // Explorer restarted: the tray is new and empty.
    if (message === taskbarCreated && taskbarCreated) {
      tray.add(Number(hwnd), CALLBACK, icons[status], tip);
      return 0;
    }
    return u.DefWindowProcW(hwnd, message, wParam, lParam);
  },
  { args: [FFIType.u64, FFIType.u32, FFIType.u64, FFIType.i64], returns: FFIType.i64 },
);

const className = wide('KahrabaAgent.tray');
const windowClass = new ArrayBuffer(80);
{
  const view = new DataView(windowClass);
  view.setUint32(0, 80, true);
  view.setBigUint64(8, BigInt(windowProc.ptr!), true);
  view.setBigUint64(24, BigInt(kernel32.symbols.GetModuleHandleW(0)), true);
  view.setBigUint64(64, BigInt(ptr(className)), true);
}
u.RegisterClassExW(new Uint8Array(windowClass));
const hwnd = Number(u.CreateWindowExW(0, className, wide(APP_NAME), 0, 0, 0, 0, 0, 0, 0, 0, 0));
taskbarCreated = u.RegisterWindowMessageW(wide('TaskbarCreated'));
if (!hwnd || !tray.add(hwnd, CALLBACK, icons.idle, tip)) post({ type: 'error', message: 'Could not add the tray icon.' });

// ---- The window (a browser app window, found by its title)

let watched: { title: Uint16Array; since: number; hwnd: number } | undefined;

function find(title: Uint16Array): number {
  return Number(u.FindWindowW(BROWSER_CLASS, title));
}

/** Bottom right of the work area, above the tray, as tray apps open. */
function place(window: number): void {
  const area = new Int32Array(4);
  const box = new Int32Array(4);
  if (!u.SystemParametersInfoW(SPI_GETWORKAREA, 0, area, 0) || !u.GetWindowRect(window, box)) return;
  const work = rect(area);
  const current = rect(box);
  const margin = Math.round(size * 0.75);
  const x = work.right - (current.right - current.left) - margin;
  const y = work.bottom - (current.bottom - current.top) - margin;
  u.SetWindowPos(window, 0, Math.max(work.left, x), Math.max(work.top, y), 0, 0, SWP_NOSIZE | SWP_NOZORDER);
}

/**
 * In front of other windows. Windows refuses the focus to a program the person is not using
 * (a pairing request arriving while they work in the browser), but a moment as topmost still
 * brings the window above the others.
 */
function raise(window: number): void {
  u.SetWindowPos(window, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
  u.SetWindowPos(window, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
  u.SetForegroundWindow(window);
}

function watchWindow(): void {
  if (!watched) return;
  if (!watched.hwnd) {
    const found = find(watched.title);
    if (found) {
      watched.hwnd = found;
      // Edge takes its first window's show state from our hidden process: show it.
      u.ShowWindow(found, SW_SHOWNORMAL);
      place(found);
      raise(found);
      post({ type: 'window', state: 'shown' });
    } else if (Date.now() - watched.since > FIND_TIMEOUT_MS) {
      watched = undefined;
      post({ type: 'window', state: 'lost' });
    }
    return;
  }
  if (!u.IsWindow(watched.hwnd)) {
    watched = undefined;
    post({ type: 'window', state: 'closed' });
  } else if (u.IsIconic(watched.hwnd)) {
    // Minimized: tray apps go to the tray instead; the agent keeps running.
    u.PostMessageW(watched.hwnd, WM_CLOSE, 0, 0);
    post({ type: 'window', state: 'tray' });
  }
}

const message = new Uint8Array(48);
let ticks = 0;
const pump = setInterval(() => {
  while (u.PeekMessageW(message, 0, 0, 0, PM_REMOVE)) {
    u.TranslateMessage(message);
    u.DispatchMessageW(message);
  }
  if (++ticks % 8 === 0) watchWindow();
  if (status === 'pairing' && ticks % 16 === 0) {
    blink = !blink;
    tray.modify(hwnd, { icon: blink ? icons.plain : icons.pairing });
  }
}, 30);

self.onmessage = (event: MessageEvent<ToTray>) => {
  const command = event.data;
  switch (command.type) {
    case 'status':
      status = command.status;
      tip = command.tip;
      tray.modify(hwnd, { icon: icons[status], tip });
      return;
    case 'balloon':
      tray.modify(hwnd, { info: { title: command.title, text: command.text } });
      return;
    case 'show': {
      const title = wide(command.title);
      const window = watched?.hwnd && u.IsWindow(watched.hwnd) ? watched.hwnd : find(title);
      if (!window) return post({ type: 'need-launch' });
      watched = { title, since: Date.now(), hwnd: window };
      u.ShowWindow(window, SW_RESTORE);
      raise(window);
      return;
    }
    case 'watch':
      watched = { title: wide(command.title), since: Date.now(), hwnd: 0 };
      return;
    case 'close-window':
      if (watched?.hwnd) u.PostMessageW(watched.hwnd, WM_CLOSE, 0, 0);
      return;
    case 'quit':
      clearInterval(pump);
      if (watched?.hwnd) u.PostMessageW(watched.hwnd, WM_CLOSE, 0, 0);
      tray.remove(hwnd);
      u.DestroyWindow(hwnd);
      for (const icon of Object.values(icons)) u.DestroyIcon(icon);
      windowProc.close();
      post({ type: 'stopped' });
      return;
  }
};

post({ type: 'ready' });
