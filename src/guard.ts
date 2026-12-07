import { isIPv4, isIPv6 } from 'node:net';

/**
 * Addresses a sketch may not reach through the agent unless it was started with
 * --allow-loopback: the computer itself. On a real ESP32 "localhost" is the board, and a
 * service on the computer is reached by the computer's LAN address, which stays allowed.
 * This keeps a page from using the agent to reach services bound to this machine only.
 */
export function isLoopback(address: string): boolean {
  if (isIPv4(address)) return address.startsWith('127.') || address === '0.0.0.0';
  if (isIPv6(address)) {
    const lower = address.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    return mapped ? isLoopback(mapped[1] ?? '') : false;
  }
  return false;
}
