import { isBun } from '../server/types.js';
import type { SerialBackend } from './backend.js';
import { nodeSerial } from './node.js';
import { windowsSerial } from './windows.js';

export type { SerialBackend, SerialHandle } from './backend.js';
export { validBaud, validComPath } from './backend.js';

/**
 * This computer's COM ports, where the agent knows how to open them (Windows today): through
 * kernel32 under Bun, through serialport under Node (the desktop app).
 * Elsewhere pages still get serial links as TCP ports.
 */
export function systemSerial(): SerialBackend | undefined {
  if (process.platform !== 'win32') return undefined;
  return isBun ? windowsSerial : nodeSerial;
}
