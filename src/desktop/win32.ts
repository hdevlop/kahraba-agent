/**
 * The few Win32 calls the tray needs, through bun:ffi. Windows x64 only. Handles are numbers.
 */
import { dlopen, FFIType, ptr } from 'bun:ffi';
import { APP_NAME } from '../brand.js';

const { i32, u32, u64, i64, ptr: P, u16 } = FFIType;

export const user32 = dlopen('user32.dll', {
  RegisterClassExW: { args: [P], returns: u16 },
  CreateWindowExW: { args: [u32, P, P, u32, i32, i32, i32, i32, u64, u64, u64, u64], returns: u64 },
  DestroyWindow: { args: [u64], returns: i32 },
  DefWindowProcW: { args: [u64, u32, u64, i64], returns: i64 },
  PeekMessageW: { args: [P, u64, u32, u32, u32], returns: i32 },
  TranslateMessage: { args: [P], returns: i32 },
  DispatchMessageW: { args: [P], returns: i64 },
  RegisterWindowMessageW: { args: [P], returns: u32 },
  CreatePopupMenu: { args: [], returns: u64 },
  AppendMenuW: { args: [u64, u32, u64, P], returns: i32 },
  TrackPopupMenu: { args: [u64, u32, i32, i32, i32, u64, u64], returns: i32 },
  DestroyMenu: { args: [u64], returns: i32 },
  GetCursorPos: { args: [P], returns: i32 },
  SetForegroundWindow: { args: [u64], returns: i32 },
  PostMessageW: { args: [u64, u32, u64, i64], returns: i32 },
  FindWindowW: { args: [P, P], returns: u64 },
  IsWindow: { args: [u64], returns: i32 },
  IsIconic: { args: [u64], returns: i32 },
  ShowWindow: { args: [u64, i32], returns: i32 },
  GetWindowRect: { args: [u64, P], returns: i32 },
  SetWindowPos: { args: [u64, u64, i32, i32, i32, i32, u32], returns: i32 },
  SystemParametersInfoW: { args: [u32, u32, P, u32], returns: i32 },
  GetSystemMetricsForDpi: { args: [i32, u32], returns: i32 },
  GetDpiForSystem: { args: [], returns: u32 },
  SetProcessDpiAwarenessContext: { args: [i64], returns: i32 },
  CreateIconIndirect: { args: [P], returns: u64 },
  DestroyIcon: { args: [u64], returns: i32 },
  MessageBoxW: { args: [u64, P, P, u32], returns: i32 },
});

/** A plain Windows message box (the app has no console to print to). */
export function messageBox(text: string, error = false): void {
  user32.symbols.MessageBoxW(0, wide(text), wide(APP_NAME), error ? 0x10 : 0x40);
}

export const shell32 = dlopen('shell32.dll', {
  Shell_NotifyIconW: { args: [u32, P], returns: i32 },
});

export const gdi32 = dlopen('gdi32.dll', {
  CreateBitmap: { args: [i32, i32, u32, u32, P], returns: u64 },
  DeleteObject: { args: [u64], returns: i32 },
});

export const kernel32 = dlopen('kernel32.dll', {
  GetModuleHandleW: { args: [u64], returns: u64 },
});

export const WM_CLOSE = 0x0010;
export const WM_COMMAND = 0x0111;
export const WM_APP = 0x8000;
export const WM_LBUTTONUP = 0x0202;
export const WM_RBUTTONUP = 0x0205;
export const WM_CONTEXTMENU = 0x007b;
export const NIN_BALLOONUSERCLICK = 0x0405;
export const PM_REMOVE = 1;
export const SW_RESTORE = 9;
export const SW_SHOWNORMAL = 1;
export const SPI_GETWORKAREA = 0x30;
export const SM_CXSMICON = 49;
export const SWP_NOSIZE = 0x1;
export const SWP_NOMOVE = 0x2;
/** HWND_TOPMOST (-1) and HWND_NOTOPMOST (-2), as the unsigned handles SetWindowPos takes. */
export const HWND_TOPMOST = 0xffffffffffffffffn;
export const HWND_NOTOPMOST = 0xfffffffffffffffen;
export const SWP_NOZORDER = 0x4;
export const SWP_NOACTIVATE = 0x10;
export const TPM_RETURNCMD = 0x100;
export const TPM_RIGHTBUTTON = 0x2;
export const MF_STRING = 0;
export const MF_SEPARATOR = 0x800;
export const MF_GRAYED = 0x1;
/** DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 */
export const PER_MONITOR_AWARE_V2 = -4;

const NIM_ADD = 0;
const NIM_MODIFY = 1;
const NIM_DELETE = 2;
const NIF_MESSAGE = 0x1;
const NIF_ICON = 0x2;
const NIF_TIP = 0x4;
const NIF_INFO = 0x10;

/** A NUL-terminated UTF-16 string that stays alive as long as the returned buffer. */
export function wide(text: string): Uint16Array {
  const out = new Uint16Array(text.length + 1);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return out;
}

function writeWide(view: DataView, offset: number, text: string, max: number): void {
  const length = Math.min(text.length, max - 1);
  for (let i = 0; i < length; i++) view.setUint16(offset + i * 2, text.charCodeAt(i), true);
  view.setUint16(offset + length * 2, 0, true);
}

/** An HICON from RGBA pixels (top row first). */
export function createIcon(rgba: Uint8Array, size: number): number {
  const bgra = new Uint8Array(rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    bgra[i] = rgba[i + 2]!;
    bgra[i + 1] = rgba[i + 1]!;
    bgra[i + 2] = rgba[i]!;
    bgra[i + 3] = rgba[i + 3]!;
  }
  const color = gdi32.symbols.CreateBitmap(size, size, 1, 32, bgra);
  const mask = gdi32.symbols.CreateBitmap(size, size, 1, 1, new Uint8Array(Math.ceil(size / 16) * 2 * size));
  const info = new ArrayBuffer(32);
  const view = new DataView(info);
  view.setInt32(0, 1, true); // fIcon
  view.setBigUint64(16, BigInt(mask), true);
  view.setBigUint64(24, BigInt(color), true);
  const icon = Number(user32.symbols.CreateIconIndirect(new Uint8Array(info)));
  gdi32.symbols.DeleteObject(color);
  gdi32.symbols.DeleteObject(mask);
  return icon;
}

/** NOTIFYICONDATAW, x64 layout (976 bytes). */
function notifyData(hwnd: number, fields: { message?: number; icon?: number; tip?: string; info?: { title: string; text: string } }): Uint8Array {
  const data = new ArrayBuffer(976);
  const view = new DataView(data);
  let flags = 0;
  view.setUint32(0, 976, true);
  view.setBigUint64(8, BigInt(hwnd), true);
  view.setUint32(16, 1, true); // uID
  if (fields.message !== undefined) {
    flags |= NIF_MESSAGE;
    view.setUint32(24, fields.message, true);
  }
  if (fields.icon !== undefined) {
    flags |= NIF_ICON;
    view.setBigUint64(32, BigInt(fields.icon), true);
  }
  if (fields.tip !== undefined) {
    flags |= NIF_TIP;
    writeWide(view, 40, fields.tip, 128);
  }
  if (fields.info) {
    flags |= NIF_INFO;
    writeWide(view, 304, fields.info.text, 256);
    writeWide(view, 820, fields.info.title, 64);
    view.setUint32(948, 0x4 | 0x20, true); // NIIF_USER | NIIF_LARGE_ICON: the tray icon
  }
  view.setUint32(20, flags, true);
  return new Uint8Array(data);
}

export const tray = {
  add(hwnd: number, message: number, icon: number, tip: string): boolean {
    return shell32.symbols.Shell_NotifyIconW(NIM_ADD, notifyData(hwnd, { message, icon, tip })) !== 0;
  },
  modify(hwnd: number, fields: { icon?: number; tip?: string; info?: { title: string; text: string } }): boolean {
    return shell32.symbols.Shell_NotifyIconW(NIM_MODIFY, notifyData(hwnd, fields)) !== 0;
  },
  remove(hwnd: number): void {
    shell32.symbols.Shell_NotifyIconW(NIM_DELETE, notifyData(hwnd, {}));
  },
};

export function rect(buffer: Int32Array): { left: number; top: number; right: number; bottom: number } {
  return { left: buffer[0]!, top: buffer[1]!, right: buffer[2]!, bottom: buffer[3]! };
}

export { ptr };
