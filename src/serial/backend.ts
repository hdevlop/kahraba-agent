import type { SerialPortInfo } from '../protocol.js';

/** An open COM port. */
export interface SerialHandle {
  write(bytes: Uint8Array): void;
  setBaud(baud: number): void;
  /** Raises (true) or drops (false) the DTR and RTS lines; one left out stays as it is. */
  setSignals(signals: { dtr?: boolean; rts?: boolean }): void;
  close(): void;
  /** Bytes the device sent. */
  onData: ((bytes: Uint8Array) => void) | undefined;
  /** It ended on its own: unplugged, or the driver stopped answering. Not called by close(). */
  onClose: ((error: string) => void) | undefined;
}

/** What the operating system offers: its COM ports, and opening one. */
export interface SerialBackend {
  list(): Promise<SerialPortInfo[]>;
  /** Rejects with a message for people ("COM5 is in use by another program."). */
  open(path: string, baud: number): Promise<SerialHandle>;
}

/** Baud rates a COM port takes: the standard ones and anything else a chip might. */
export function validBaud(baud: unknown): baud is number {
  return typeof baud === 'number' && Number.isInteger(baud) && baud >= 50 && baud <= 4_000_000;
}

/** "COM5", "com12" (no device paths: only ports the list could show). */
export function validComPath(path: unknown): path is string {
  return typeof path === 'string' && /^COM\d{1,3}$/i.test(path);
}
