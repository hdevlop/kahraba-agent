import type { SerialBackend } from './backend.js';
import { windowsSerial } from './windows.js';

export type { SerialBackend, SerialHandle } from './backend.js';
export { validBaud, validComPath } from './backend.js';

/**
 * This computer's COM ports, where the agent knows how to open them (Windows today).
 * Elsewhere pages still get serial links as TCP ports.
 */
export function systemSerial(): SerialBackend | undefined {
  return process.platform === 'win32' ? windowsSerial : undefined;
}
