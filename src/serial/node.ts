/**
 * COM ports under Node (the KahrabaLab desktop app), through the serialport package, whose
 * native part is a Node-API prebuild that Electron loads as it is. Listed like the Bun
 * backend's, from the registry, so both name ports alike. Loaded on first use: the Bun builds
 * never load serialport's native module.
 */
import type { SerialPort } from 'serialport';
import type { SerialBackend, SerialHandle } from './backend.js';
import { listWindowsPorts } from './windows.js';

/** Bytes kept for a port that cannot send fast enough; more are dropped, as a UART would. */
const MAX_PENDING = 1024 * 1024;

let serialport: Promise<typeof import('serialport')> | undefined;

function openError(path: string, error: Error): string {
  const message = error.message;
  if (/access denied/i.test(message)) return `${path} is in use by another program (or another tab): close it there first.`;
  if (/file not found|cannot find|no such file/i.test(message)) return `${path} is not on this computer (unplugged?).`;
  if (/semaphore timeout/i.test(message)) return `${path} did not answer: is the Bluetooth device on and in range?`;
  return `${path} could not be opened (${message.replace(/^Opening \S+: /, '')}).`;
}

class NodePort implements SerialHandle {
  onData: ((bytes: Uint8Array) => void) | undefined;
  onClose: ((error: string) => void) | undefined;
  private pendingBytes = 0;
  private open = true;

  constructor(
    private readonly path: string,
    private readonly port: SerialPort,
  ) {
    port.on('data', (bytes: Buffer) => this.onData?.(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)));
    // Closed by the driver (unplugged) or by an error; close() turns the handlers off first.
    port.on('close', () => this.stop(`${this.path} stopped answering: was it unplugged?`));
    port.on('error', () => this.stop(`${this.path} stopped answering: was it unplugged?`));
  }

  write(bytes: Uint8Array): void {
    if (!this.open || !bytes.length) return;
    if (this.pendingBytes + bytes.length > MAX_PENDING) return;
    this.pendingBytes += bytes.length;
    this.port.write(Buffer.from(bytes), () => (this.pendingBytes -= bytes.length));
  }

  setBaud(baud: number): void {
    if (this.open) this.port.update({ baudRate: baud }, () => {});
  }

  setSignals({ dtr, rts }: { dtr?: boolean; rts?: boolean }): void {
    if (!this.open) return;
    this.port.set({ ...(dtr !== undefined ? { dtr } : {}), ...(rts !== undefined ? { rts } : {}) }, (error) => {
      if (error) this.stop(`${this.path} stopped answering: was it unplugged?`);
    });
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    this.port.removeAllListeners();
    this.port.on('error', () => {});
    if (this.port.isOpen) this.port.close(() => {});
  }

  private stop(error: string): void {
    if (!this.open) return;
    this.close();
    this.onClose?.(error);
  }
}

export const nodeSerial: SerialBackend = {
  list: listWindowsPorts,

  async open(path, baud) {
    const { SerialPort } = await (serialport ??= import('serialport'));
    const name = path.toUpperCase();
    // 8N1, no flow control.
    const port = new SerialPort({ path: name, baudRate: baud, autoOpen: false, dataBits: 8, parity: 'none', stopBits: 1, rtscts: false });
    await new Promise<void>((resolve, reject) => port.open((error) => (error ? reject(new Error(openError(name, error))) : resolve())));
    // DTR and RTS on, as the Arduino IDE and browsers set them: a board with auto-reset (an
    // Uno) restarts when the port opens. serialport leaves RTS off without flow control.
    await new Promise<void>((resolve) => port.set({ dtr: true, rts: true }, () => resolve()));
    return new NodePort(name, port);
  },
};
