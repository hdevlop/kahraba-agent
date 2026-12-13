/**
 * What the agent and the page say to each other over one WebSocket. Control messages are JSON
 * text frames; bytes travel in binary frames (see encodeTcp, encodeUdp, encodeSerial). Shared by the agent
 * and the browser client, so nothing here may use Node or Bun APIs.
 */

export const DEFAULT_PORT = 47321;
export const PROTOCOL_VERSION = 1;
/** WebSocket close code: the person at the computer denied or revoked this page; do not retry. */
export const CLOSE_DENIED = 4003;
/** The agent's MQTT broker, as sketches name it (agents from 0.6). */
export const BROKER_HOST = 'broker.kahraba';
export const BROKER_PORT = 1883;

/** A WiFi network the computer can see. */
export interface ScannedNetwork {
  readonly ssid: string;
  readonly bssid?: string;
  /** dBm. */
  readonly rssi: number;
  readonly channel?: number;
  /** Asks for a password. */
  readonly secured: boolean;
}

/** A COM port on this computer. */
export interface SerialPortInfo {
  /** "COM5". */
  readonly path: string;
  /** usb: a USB serial chip or a board's own USB; virtual: one end of a virtual pair. */
  readonly kind: 'usb' | 'bluetooth' | 'virtual' | 'builtin' | 'other';
  /** What Windows calls it, e.g. "USB-SERIAL CH340 (COM5)"; the path when it has no name. */
  readonly label: string;
  /** The other end of a virtual pair: what to open in the other program. */
  readonly partner?: string;
}

/**
 * What an agent can do beyond the network (ReadyInfo.features). app-window: open the page's
 * site in a browser window of its own, without the person's extensions (0.5 and later).
 * mqtt-broker: an MQTT broker sketches reach at BROKER_HOST:BROKER_PORT (0.6 and later).
 */
export type AgentFeature = 'serial' | 'serial-tcp' | 'serial-signals' | 'app-window' | 'mqtt-broker';

/**
 * Connection ids: the page numbers the connections it dials with odd ids, the agent numbers the
 * ones it accepts with even ids, so neither side has to ask the other.
 */
export type ClientMessage =
  | { t: 'hello'; v: number }
  | { t: 'pair'; code: string }
  | { t: 'scan'; id: number }
  /**
   * Listen on a real TCP port (0: any free one); `lan` opens it to other devices too. `name`
   * labels it in the agent's window (the board, e.g. "U1").
   */
  | { t: 'listen'; id: number; port: number; lan: boolean; name?: string }
  | { t: 'unlisten'; id: number }
  | { t: 'dial'; conn: number; host: string; port: number; tls: boolean }
  /** An accepted connection has nowhere to go (nothing listens in the sketch). */
  | { t: 'refuse'; conn: number }
  | { t: 'close'; conn: number }
  | { t: 'serial-list'; id: number }
  /**
   * Opens a COM port as serial link `link` (the page numbers them, 1 to 65535). `name` labels
   * it in the agent's window (the part, e.g. "USB1").
   */
  | { t: 'serial-open'; link: number; path: string; baud: number; name?: string }
  /**
   * Serial link `link` as a TCP port on this computer (127.0.0.1 only), for programs that
   * speak serial over TCP (pyserial's socket://, PuTTY raw...). `port` is the one wanted; a
   * free one when it is taken or 0.
   */
  | { t: 'serial-serve'; link: number; port: number; name?: string }
  | { t: 'serial-baud'; link: number; baud: number }
  /**
   * Raises (true) or drops (false) a COM port's DTR and RTS lines; one left out stays as it is.
   * Dropping and raising them resets an Arduino-style board into its bootloader.
   */
  | { t: 'serial-signals'; link: number; dtr?: boolean; rts?: boolean }
  | { t: 'serial-close'; link: number }
  /**
   * Opens `path` (from "/") on the page's own origin in an app window with a browser profile
   * of its own: no extensions, so nothing else runs in the page. With `shortcut`, also puts a
   * shortcut by that name on the desktop that opens the same window; `icon`, a PNG's path on
   * the same origin, is its icon.
   */
  | { t: 'app-window'; id: number; path: string; shortcut?: string; icon?: string }
  /**
   * The page on the agent's MQTT broker: what it subscribes to (mqtt-message brings what the
   * filters take) and what it publishes, as text. Its first one also brings mqtt-clients.
   */
  | { t: 'mqtt-subscribe'; id: number; filter: string }
  | { t: 'mqtt-unsubscribe'; id: number; filter: string }
  | { t: 'mqtt-publish'; id: number; topic: string; payload: string; retain?: boolean };

export interface ReadyInfo {
  readonly v: number;
  /** The agent's own version. */
  readonly version: string;
  readonly platform: string;
  /** The computer's IPv4 addresses on its networks (what phones on the LAN reach it by). */
  readonly addresses: readonly string[];
  /** Missing on agents before 0.3. */
  readonly features?: readonly AgentFeature[];
}

export type AgentMessage =
  /** This page's origin is not approved yet: the agent shows a code to type in. */
  | { t: 'pair-required' }
  | { t: 'pair-failed'; message: string }
  | ({ t: 'ready' } & ReadyInfo)
  | { t: 'scan-result'; id: number; networks: ScannedNetwork[] }
  | { t: 'listening'; id: number; port: number; urls: string[] }
  | { t: 'accepted'; listener: number; conn: number; remote: string }
  | { t: 'dialed'; conn: number }
  | { t: 'closed'; conn: number; error?: string }
  | { t: 'serial-ports'; id: number; ports: SerialPortInfo[] }
  /** The link is open; `port` is the TCP port of a served link. */
  | { t: 'serial-opened'; link: number; port?: number }
  /** How many programs are connected to a served link. */
  | { t: 'serial-peers'; link: number; peers: number }
  /** It could not open, or it ended (the device was unplugged...). */
  | { t: 'serial-closed'; link: number; error?: string }
  /** The window is opening; `shortcut` whether the desktop shortcut was made. */
  | { t: 'app-window-opened'; id: number; shortcut: boolean }
  /** An mqtt-subscribe, mqtt-unsubscribe or mqtt-publish was done. */
  | { t: 'mqtt-ok'; id: number }
  /** A message the page's subscriptions take; the payload as text (UTF-8). */
  | { t: 'mqtt-message'; topic: string; payload: string; retain: boolean }
  /** The client ids connected to the broker (boards, programs), whenever they change. */
  | { t: 'mqtt-clients'; clients: string[] }
  /** A request failed (id set), or the agent could not make sense of a message. */
  | { t: 'error'; id?: number; message: string };

// ---- Binary frames

export const FRAME_TCP = 1;
export const FRAME_UDP = 2;
export const FRAME_SERIAL = 3;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** [1][conn u32][bytes] */
export function encodeTcp(conn: number, bytes: Uint8Array): Uint8Array {
  const frame = new Uint8Array(5 + bytes.length);
  frame[0] = FRAME_TCP;
  new DataView(frame.buffer).setUint32(1, conn);
  frame.set(bytes, 5);
  return frame;
}

/**
 * A datagram, either way: [2][link u16][localPort u16][remotePort u16][host length u8][host][bytes].
 * `link` tells boards of the same page apart; `localPort` is the sketch's port; host and
 * remotePort are where it goes (page to agent) or where it came from (agent to page).
 */
export interface UdpFrame {
  readonly link: number;
  readonly localPort: number;
  readonly host: string;
  readonly remotePort: number;
  readonly bytes: Uint8Array;
}

export function encodeUdp(frame: UdpFrame): Uint8Array {
  const host = encoder.encode(frame.host).subarray(0, 255);
  const out = new Uint8Array(8 + host.length + frame.bytes.length);
  const view = new DataView(out.buffer);
  out[0] = FRAME_UDP;
  view.setUint16(1, frame.link);
  view.setUint16(3, frame.localPort);
  view.setUint16(5, frame.remotePort);
  out[7] = host.length;
  out.set(host, 8);
  out.set(frame.bytes, 8 + host.length);
  return out;
}

/** [3][link u16][bytes] */
export function encodeSerial(link: number, bytes: Uint8Array): Uint8Array {
  const frame = new Uint8Array(3 + bytes.length);
  frame[0] = FRAME_SERIAL;
  new DataView(frame.buffer).setUint16(1, link);
  frame.set(bytes, 3);
  return frame;
}

export type Frame =
  | { kind: 'tcp'; conn: number; bytes: Uint8Array }
  | ({ kind: 'udp' } & UdpFrame)
  | { kind: 'serial'; link: number; bytes: Uint8Array };

/** undefined when the frame is malformed. */
export function decodeFrame(data: Uint8Array): Frame | undefined {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data[0] === FRAME_TCP && data.length >= 5) {
    return { kind: 'tcp', conn: view.getUint32(1), bytes: data.subarray(5) };
  }
  if (data[0] === FRAME_UDP && data.length >= 8) {
    const hostLength = data[7] ?? 0;
    if (data.length < 8 + hostLength) return undefined;
    return {
      kind: 'udp',
      link: view.getUint16(1),
      localPort: view.getUint16(3),
      remotePort: view.getUint16(5),
      host: decoder.decode(data.subarray(8, 8 + hostLength)),
      bytes: data.subarray(8 + hostLength),
    };
  }
  if (data[0] === FRAME_SERIAL && data.length >= 3) {
    return { kind: 'serial', link: view.getUint16(1), bytes: data.subarray(3) };
  }
  return undefined;
}

/** Windows reports signal quality in percent; this is the mapping it uses (100% = -50 dBm). */
export function percentToDbm(percent: number): number {
  return Math.round(Math.min(100, Math.max(0, percent)) / 2 - 100);
}
