/**
 * COM ports on Windows: listed from the registry (and named by Plug and Play), opened through
 * kernel32 with bun:ffi (loaded on the first open, so Node can import this file for the list).
 * Reads never block: the port is polled on a timer, which a serial line
 * (at most a few hundred kilobytes a second) keeps well ahead of.
 */
import type { SerialPortInfo } from '../protocol.js';
import { runProgram } from '../run.js';
import type { SerialBackend, SerialHandle } from './backend.js';

type Ffi = typeof import('bun:ffi');
let ptr: Ffi['ptr'];
let kernel32: Awaited<ReturnType<typeof load>> | undefined;
async function load() {
  const ffi: Ffi = await import('bun:ffi');
  ptr = ffi.ptr;
  const { i32, u32, ptr: P, i64_fast } = ffi.FFIType;
  return ffi.dlopen('kernel32.dll', {
    CreateFileW: { args: [P, u32, u32, P, u32, u32, i64_fast], returns: i64_fast },
    CloseHandle: { args: [i64_fast], returns: i32 },
    ReadFile: { args: [i64_fast, P, u32, P, P], returns: i32 },
    WriteFile: { args: [i64_fast, P, u32, P, P], returns: i32 },
    GetCommState: { args: [i64_fast, P], returns: i32 },
    SetCommState: { args: [i64_fast, P], returns: i32 },
    SetCommTimeouts: { args: [i64_fast, P], returns: i32 },
    SetupComm: { args: [i64_fast, u32, u32], returns: i32 },
    PurgeComm: { args: [i64_fast, u32], returns: i32 },
    EscapeCommFunction: { args: [i64_fast, u32], returns: i32 },
    GetLastError: { args: [], returns: u32 },
  }).symbols;
}

const GENERIC_READ = 0x80000000;
const GENERIC_WRITE = 0x40000000;
const OPEN_EXISTING = 3;
const INVALID_HANDLE = -1;
const PURGE_ALL = 0x1 | 0x2 | 0x4 | 0x8;
const MAXDWORD = 0xffffffff;
// EscapeCommFunction's functions.
const SETRTS = 3;
const CLRRTS = 4;
const SETDTR = 5;
const CLRDTR = 6;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_ACCESS_DENIED = 5;
const ERROR_SEM_TIMEOUT = 121;
const ERROR_TIMEOUT = 1460;

const POLL_MS = 8;
const READ_SIZE = 16 * 1024;
const QUEUE_BUFFER = 64 * 1024;
/** How long one WriteFile may hold the agent when the port's buffer is full. */
const WRITE_TIMEOUT_MS = 20;
/** Bytes kept for a port that cannot send fast enough; more are dropped, as a UART would. */
const MAX_PENDING = 1024 * 1024;

const wide = (text: string) => Buffer.from(`${text}\0`, 'utf16le');

function openError(path: string, code: number): string {
  if (code === ERROR_ACCESS_DENIED) return `${path} is in use by another program (or another tab): close it there first.`;
  if (code === ERROR_FILE_NOT_FOUND) return `${path} is not on this computer (unplugged?).`;
  if (code === ERROR_SEM_TIMEOUT) return `${path} did not answer: is the Bluetooth device on and in range?`;
  return `${path} could not be opened (Windows error ${code}).`;
}

/**
 * DCB: 8 data bits, no parity, one stop bit, no flow control. DTR and RTS on, as the Arduino IDE
 * and browsers set them: a board with auto-reset (an Uno) restarts when the port opens.
 */
function configure(handle: number, baud: number): boolean {
  const k = kernel32!;
  const dcb = new Uint8Array(28);
  const view = new DataView(dcb.buffer);
  view.setUint32(0, 28, true);
  if (!k.GetCommState(handle, ptr(dcb))) return false;
  view.setUint32(4, baud, true);
  const fBinary = 1;
  const dtrEnable = 1 << 4;
  const rtsEnable = 1 << 12;
  view.setUint32(8, fBinary | dtrEnable | rtsEnable, true);
  dcb[18] = 8; // ByteSize
  dcb[19] = 0; // NOPARITY
  dcb[20] = 0; // ONESTOPBIT
  return k.SetCommState(handle, ptr(dcb)) !== 0;
}

class WindowsPort implements SerialHandle {
  onData: ((bytes: Uint8Array) => void) | undefined;
  onClose: ((error: string) => void) | undefined;
  private readonly buffer = new Uint8Array(READ_SIZE);
  private readonly count = new Uint32Array(1);
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;
  private timer: ReturnType<typeof setInterval>;
  private open = true;

  constructor(
    private readonly path: string,
    private readonly handle: number,
  ) {
    this.timer = setInterval(() => this.poll(), POLL_MS);
  }

  write(bytes: Uint8Array): void {
    if (!this.open || !bytes.length) return;
    if (this.pendingBytes + bytes.length > MAX_PENDING) return;
    this.pending.push(bytes.slice());
    this.pendingBytes += bytes.length;
    this.flush();
  }

  setBaud(baud: number): void {
    if (this.open) configure(this.handle, baud);
  }

  setSignals({ dtr, rts }: { dtr?: boolean; rts?: boolean }): void {
    if (!this.open) return;
    const k = kernel32!;
    if (dtr !== undefined && !k.EscapeCommFunction(this.handle, dtr ? SETDTR : CLRDTR)) return this.fail();
    if (rts !== undefined && !k.EscapeCommFunction(this.handle, rts ? SETRTS : CLRRTS)) return this.fail();
  }

  close(): void {
    this.stop();
  }

  private stop(error?: string): void {
    if (!this.open) return;
    this.open = false;
    clearInterval(this.timer);
    kernel32!.PurgeComm(this.handle, PURGE_ALL);
    kernel32!.CloseHandle(this.handle);
    this.pending = [];
    if (error !== undefined) this.onClose?.(error);
  }

  private fail(): void {
    this.stop(`${this.path} stopped answering: was it unplugged?`);
  }

  private poll(): void {
    const k = kernel32!;
    // Several reads when the device sends faster than one buffer a tick.
    for (let i = 0; i < 8 && this.open; i++) {
      if (!k.ReadFile(this.handle, ptr(this.buffer), READ_SIZE, ptr(this.count), null)) return this.fail();
      const got = this.count[0]!;
      if (!got) break;
      this.onData?.(this.buffer.slice(0, got));
      if (got < READ_SIZE) break;
    }
    if (this.open) this.flush();
  }

  private flush(): void {
    const k = kernel32!;
    while (this.open && this.pending.length) {
      const chunk = this.pending[0]!;
      this.count[0] = 0;
      if (!k.WriteFile(this.handle, ptr(chunk), chunk.length, ptr(this.count), null)) {
        const code = k.GetLastError();
        if (code !== ERROR_TIMEOUT && code !== ERROR_SEM_TIMEOUT) return this.fail();
      }
      const sent = this.count[0]!;
      this.pendingBytes -= sent;
      if (sent < chunk.length) {
        // The port's buffer is full: the rest goes on a later tick.
        this.pending[0] = chunk.subarray(sent);
        return;
      }
      this.pending.shift();
    }
  }
}

async function run(command: string[], timeoutMs: number): Promise<string> {
  return (await runProgram(command, timeoutMs)).out;
}

/** `reg query HKLM\HARDWARE\DEVICEMAP\SERIALCOMM`: driver device -> COM name. */
export function parseSerialComm(text: string): { device: string; path: string }[] {
  const ports: { device: string; path: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(\S.*?)\s+REG_SZ\s+(COM\d+)\s*$/i.exec(line);
    if (match) ports.push({ device: match[1]!, path: match[2]!.toUpperCase() });
  }
  return ports;
}

/** Plug and Play names, "USB-SERIAL CH340 (COM5)", by COM name. */
export function parsePnpNames(text: string): Map<string, string> {
  const names = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /\((COM\d+)\)\s*$/i.exec(line.trim());
    if (match) names.set(match[1]!.toUpperCase(), line.trim());
  }
  return names;
}

/** What each port is, from its driver's device name and its Plug and Play name. */
export function describePorts(devices: readonly { device: string; path: string }[], names: ReadonlyMap<string, string>): SerialPortInfo[] {
  const byDevice = new Map(devices.map((d) => [d.device.toLowerCase(), d.path]));
  const ports = devices.map(({ device, path }): SerialPortInfo => {
    const label = names.get(path) ?? path;
    // com0com: \Device\com0com10 and \Device\com0com20 are the two ends of pair 0.
    const pair = /\\com0com([12])(\d+)$/i.exec(device);
    if (pair) {
      const partner = byDevice.get(device.toLowerCase().replace(/com0com[12](\d+)$/, `com0com${pair[1] === '1' ? '2' : '1'}$1`));
      return { path, kind: 'virtual', label, ...(partner ? { partner } : {}) };
    }
    const both = `${device} ${label}`;
    if (/bthmodem|bluetooth/i.test(both)) return { path, kind: 'bluetooth', label };
    if (/virtual|emulator|vspd|vsport|vserial/i.test(both)) return { path, kind: 'virtual', label };
    if (/usbser|silabser|vcp\d|ch34|wch|prolific|pl2303|ftdi|cp210|usb/i.test(both)) return { path, kind: 'usb', label };
    if (/\\Device\\Serial\d+$/i.test(device)) return { path, kind: 'builtin', label };
    return { path, kind: 'other', label };
  });
  const number = (path: string) => Number(path.slice(3));
  return ports.sort((a, b) => number(a.path) - number(b.path));
}

/** The COM ports, by the registry, with their Plug and Play names. */
export async function listWindowsPorts(): Promise<SerialPortInfo[]> {
  const [registry, pnp] = await Promise.all([
    run(['reg', 'query', 'HKLM\\HARDWARE\\DEVICEMAP\\SERIALCOMM'], 5000).catch(() => ''),
    run(
      [
        'powershell.exe',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "Get-CimInstance Win32_PnPEntity -Filter \"PNPClass='Ports'\" | ForEach-Object { $_.Name }",
      ],
      6000,
    ).catch(() => ''),
  ]);
  return describePorts(parseSerialComm(registry), parsePnpNames(pnp));
}

/** COM ports through kernel32: Bun only (bun:ffi). Under Node, see node.ts. */
export const windowsSerial: SerialBackend = {
  list: listWindowsPorts,

  async open(path, baud) {
    kernel32 ??= await load();
    const k = kernel32;
    const name = path.toUpperCase();
    const handle = k.CreateFileW(ptr(wide(`\\\\.\\${name}`)), GENERIC_READ | GENERIC_WRITE, 0, null, OPEN_EXISTING, 0, 0) as number;
    if (handle === INVALID_HANDLE || handle === 0) throw new Error(openError(name, k.GetLastError()));
    // Bigger driver buffers when the driver takes them (not all do: no harm).
    k.SetupComm(handle, QUEUE_BUFFER, QUEUE_BUFFER);
    const ok =
      configure(handle, baud) &&
      // Reads return at once with what has arrived; writes wait a little when the buffer is full.
      k.SetCommTimeouts(handle, ptr(new Uint32Array([MAXDWORD, 0, 0, 0, WRITE_TIMEOUT_MS]))) !== 0;
    if (!ok) {
      const code = k.GetLastError();
      k.CloseHandle(handle);
      throw new Error(`${name} would not take ${baud} baud (Windows error ${code}).`);
    }
    k.PurgeComm(handle, PURGE_ALL);
    return new WindowsPort(name, handle);
  },
};
