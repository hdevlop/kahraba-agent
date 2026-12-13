import { createSocket, type Socket as UdpSocket } from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { connect as netConnect, createServer, isIP, type Server as NetServer, type Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import { connect as tlsConnect } from 'node:tls';
import type { Server, ServerWebSocket } from 'bun';
import { APP_NAME, COMMAND } from './brand.js';
import { ConfigStore, normalizeOrigin } from './config.js';
import { isLoopback } from './guard.js';
import { MqttBroker, type MqttConnection, type MqttPageClient } from './mqtt.js';
import {
  BROKER_HOST,
  BROKER_PORT,
  CLOSE_DENIED,
  decodeFrame,
  DEFAULT_PORT,
  encodeSerial,
  encodeTcp,
  encodeUdp,
  PROTOCOL_VERSION,
  type AgentFeature,
  type AgentMessage,
  type ClientMessage,
  type ScannedNetwork,
  type UdpFrame,
} from './protocol.js';
import { scanWifi } from './scan.js';
import { systemSerial, validBaud, validComPath, type SerialBackend, type SerialHandle } from './serial/index.js';

/**
 * More on the agent's server: the desktop app's window and its control socket. fetch() sees
 * each request first (undefined passes it on); `upgrade` turns it into a WebSocket whose
 * events go to open/message/close.
 */
export interface AgentExtension {
  readonly routes?: Record<string, unknown>;
  fetch?(request: Request, upgrade: (data: unknown) => boolean): Response | undefined | Promise<Response | undefined>;
  open?(ws: ServerWebSocket<ExtensionData>): void;
  message?(ws: ServerWebSocket<ExtensionData>, message: string | Buffer): void;
  close?(ws: ServerWebSocket<ExtensionData>): void;
}

export interface ExtensionData {
  readonly extension: true;
  readonly data: unknown;
}

export interface AgentOptions {
  /** The WebSocket port on 127.0.0.1 (default 47321; 0 picks a free one). */
  readonly port?: number;
  /** Approved origins; in memory when omitted. */
  readonly config?: ConfigStore;
  /** Let sketches reach this computer's loopback addresses (127.0.0.1, ::1). */
  readonly allowLoopback?: boolean;
  /** Let pages open ports to the LAN (default true); without, they listen on this computer only. */
  readonly allowLan?: boolean;
  /** Let pages open this computer's COM ports (default true). */
  readonly allowSerial?: boolean;
  /** How COM ports are listed and opened; null: none (default: this system's, if supported). */
  readonly serial?: SerialBackend | null;
  /** Logs each connection, not only sessions and listeners. */
  readonly verbose?: boolean;
  readonly version?: string;
  readonly log?: (line: string) => void;
  /** Replaces the operating system's WiFi scan (tests). */
  readonly scan?: () => Promise<ScannedNetwork[]>;
  /** A page asks to pair: show the code to the person at the computer. Logged by default. */
  readonly onPairingCode?: (origin: string, code: string) => void;
  readonly extension?: AgentExtension;
  /**
   * Opens a paired page's URL in a browser window of its own (no extensions), and with
   * `shortcut` a desktop shortcut by that name to it; resolves whether the shortcut was made.
   * Without it pages cannot ask (the command line has none).
   */
  readonly openApp?: (request: AppWindowRequest) => Promise<{ shortcut: boolean }>;
  /** Run the MQTT broker sketches reach at broker.kahraba:1883 (default true). */
  readonly mqtt?: boolean;
}

export interface AppWindowRequest {
  /** On the page's own origin. */
  readonly url: string;
  readonly origin: string;
  /** The desktop shortcut's name, safe as a file name. */
  readonly shortcut?: string;
  /** A PNG on the page's origin for the shortcut's icon. */
  readonly icon?: string;
}

/**
 * The URL a page may open in an app window: `path` on its own origin, so a page cannot send
 * the window anywhere else; undefined for anything that leaves it.
 */
export function appWindowUrl(origin: string, path: unknown): string | undefined {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || path.length > 2048) return undefined;
  if (/[\s\\]/.test(path)) return undefined;
  try {
    const url = new URL(path, origin);
    return url.origin === origin ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** A shortcut's name as a file name: letters, digits, spaces and a few marks, at most 60. */
export function shortcutName(name: unknown): string | undefined {
  if (typeof name !== 'string') return undefined;
  const clean = name
    .replace(/[^\p{L}\p{N} ()\-_.]/gu, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+|[\s.]+$/g, '')
    .slice(0, 60);
  return clean || undefined;
}

/** A page as the agent's window shows it. */
export interface SessionView {
  readonly id: number;
  readonly origin: string;
  /** hello: connected, not introduced yet; pairing: waiting for the code or Allow. */
  readonly state: 'hello' | 'pairing' | 'ready';
  readonly code?: string;
  readonly since: number;
  readonly listeners: readonly ListenerView[];
  readonly connections: number;
  readonly serial: readonly SerialView[];
}

/** A serial link: a COM port the page opened, or a TCP port programs connect to. */
export interface SerialView {
  readonly link: number;
  readonly name?: string;
  /** "COM5", or "localhost:7001". */
  readonly target: string;
  /** Programs connected to a TCP one. */
  readonly peers?: number;
}

export interface ListenerView {
  readonly id: number;
  readonly name?: string;
  readonly port: number;
  readonly lan: boolean;
  readonly urls: readonly string[];
}

export interface ActivityEntry {
  readonly time: number;
  readonly text: string;
  readonly level: 'info' | 'warning';
}

const MAX_CONNECTIONS = 256;
const MAX_LISTENERS = 16;
const MAX_UDP_SOCKETS = 32;
const MAX_SERIAL = 16;
const MAX_SERIAL_PEERS = 8;
const MAX_ACTIVITY = 200;
const DIAL_TIMEOUT_MS = 10_000;
const PAIR_TRIES = 5;
const PAIR_TTL_MS = 5 * 60_000;
/** After Deny, the same page is turned away at once for this long (no prompt loop). */
const DENY_COOLDOWN_MS = 60_000;
/** How long a refused connection waits for its first bytes, to answer HTTP with a page. */
const REFUSE_WAIT_MS = 1000;
/** A page opens at most one app window this often, so a page cannot flood the screen. */
const APP_WINDOW_COOLDOWN_MS = 3000;

interface SessionData {
  readonly extension?: false;
  origin: string;
  session?: Session;
}

type SocketData = SessionData | ExtensionData;

/** Adapters only this computer reaches: Hyper-V and WSL switches, VMs, Docker. */
const VIRTUAL_ADAPTER = /vethernet|hyper-v|wsl|virtualbox|vmware|docker|vbox|loopback/i;

/** The computer's IPv4 addresses that other devices can reach. */
export function lanAddresses(): string[] {
  const found: string[] = [];
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    if (VIRTUAL_ADAPTER.test(name)) continue;
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal && !entry.address.startsWith('169.254.')) found.push(entry.address);
    }
  }
  return found;
}

/** "https://app.example.com" -> "app.example.com", for messages. */
function short(origin: string): string {
  return origin.replace(/^https?:\/\//, '');
}

/** The agent: one WebSocket server on 127.0.0.1, one Session per connected page. */
export class Agent {
  readonly config: ConfigStore;
  readonly sessions = new Set<Session>();
  allowLoopback: boolean;
  allowLan: boolean;
  allowSerial: boolean;
  readonly serial: SerialBackend | undefined;
  /** The MQTT broker at broker.kahraba:1883, while it is turned on. */
  broker: MqttBroker | undefined;
  /** Something the window shows changed. */
  onChange: (() => void) | undefined;
  private server: Server<SocketData> | undefined;
  private scanning: Promise<ScannedNetwork[]> | undefined;
  private readonly activity: ActivityEntry[] = [];
  private readonly denied = new Map<string, number>();
  private nextSession = 1;

  constructor(readonly options: AgentOptions = {}) {
    this.config = options.config ?? new ConfigStore();
    this.allowLoopback = options.allowLoopback ?? false;
    this.allowLan = options.allowLan ?? true;
    this.allowSerial = options.allowSerial ?? true;
    this.serial = options.serial === null ? undefined : (options.serial ?? systemSerial());
    if (options.mqtt !== false) this.broker = this.createBroker();
  }

  private createBroker(): MqttBroker {
    const broker = new MqttBroker({ log: (line) => this.record(line, { detail: true }) });
    broker.onChange = () => {
      if (this.broker !== broker) return;
      const clients = broker.clientIds();
      for (const session of this.sessions) session.mqttClients(clients);
      this.changed();
    };
    return broker;
  }

  /**
   * Turns the MQTT broker on or off. Turning it off disconnects the sketches on it. Pages
   * learn what the agent offers when they connect, so the connected ones are sent to
   * connect again; their clients do so by themselves.
   */
  setMqtt(on: boolean): void {
    if (on === !!this.broker) return;
    const old = this.broker;
    this.broker = on ? this.createBroker() : undefined;
    old?.close();
    for (const session of [...this.sessions]) session.reconnect();
    this.changed();
  }

  /** What pages may use now, beyond the network. */
  features(): AgentFeature[] {
    return [
      ...(this.serial && this.allowSerial ? (['serial', 'serial-signals'] as const) : []),
      'serial-tcp',
      ...(this.options.openApp ? (['app-window'] as const) : []),
      ...(this.broker ? (['mqtt-broker'] as const) : []),
    ];
  }

  get port(): number {
    return this.server?.port ?? 0;
  }

  get version(): string {
    return this.options.version ?? 'dev';
  }

  /** Logged, and kept for the window; `detail` lines reach the log only when verbose. */
  record(text: string, options: { level?: 'info' | 'warning'; detail?: boolean } = {}): void {
    this.activity.push({ time: Date.now(), text, level: options.level ?? 'info' });
    if (this.activity.length > MAX_ACTIVITY) this.activity.splice(0, this.activity.length - MAX_ACTIVITY);
    if (!options.detail || this.options.verbose) (this.options.log ?? console.log)(text);
    this.changed();
  }

  changed(): void {
    this.onChange?.();
  }

  newSessionId(): number {
    return this.nextSession++;
  }

  start(): this {
    const extension = this.options.extension;
    this.server = Bun.serve<SocketData>({
      hostname: '127.0.0.1',
      port: this.options.port ?? DEFAULT_PORT,
      // No live reloading or error overlays in the window's page.
      development: false,
      ...(extension?.routes ? { routes: extension.routes as never } : {}),
      fetch: async (request, server) => {
        if (extension?.fetch) {
          let upgraded = false;
          const answer = await extension.fetch(request, (data) => (upgraded = server.upgrade(request, { data: { extension: true, data } })));
          if (upgraded) return undefined;
          if (answer !== undefined) return answer;
        }
        if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
          return new Response(`${COMMAND} ${this.version}\n`, { headers: { 'content-type': 'text/plain' } });
        }
        // Browsers always send Origin with a WebSocket and pages cannot forge it: it is what
        // pairing approves.
        const origin = normalizeOrigin(request.headers.get('origin') ?? '');
        if (!origin) return new Response('Only web pages can connect (no Origin header).', { status: 403 });
        if (server.upgrade(request, { data: { origin } })) return undefined;
        return new Response('Expected a WebSocket.', { status: 426 });
      },
      websocket: {
        data: {} as SocketData,
        maxPayloadLength: 16 * 1024 * 1024,
        open: (ws) => {
          if (ws.data.extension) return extension?.open?.(ws as ServerWebSocket<ExtensionData>);
          const session = new Session(this, ws as ServerWebSocket<SessionData>);
          ws.data.session = session;
          this.sessions.add(session);
          this.changed();
        },
        message: (ws, message) => {
          if (ws.data.extension) return extension?.message?.(ws as ServerWebSocket<ExtensionData>, message);
          ws.data.session?.receive(message);
        },
        drain: (ws) => {
          if (!ws.data.extension) ws.data.session?.drain();
        },
        close: (ws) => {
          if (ws.data.extension) return extension?.close?.(ws as ServerWebSocket<ExtensionData>);
          const session = ws.data.session;
          if (!session) return;
          session.dispose();
          this.sessions.delete(session);
          this.changed();
        },
      },
    });
    return this;
  }

  async stop(): Promise<void> {
    for (const session of this.sessions) session.dispose();
    this.sessions.clear();
    this.broker?.close();
    await this.server?.stop(true);
    this.server = undefined;
  }

  /** Concurrent requests share one scan. */
  scan(): Promise<ScannedNetwork[]> {
    this.scanning ??= (this.options.scan ?? scanWifi)().finally(() => (this.scanning = undefined));
    return this.scanning;
  }

  snapshot(): { sessions: SessionView[]; activity: ActivityEntry[]; mqttClients: string[] } {
    return {
      sessions: [...this.sessions].map((s) => s.view()),
      activity: [...this.activity],
      mqttClients: this.broker?.clientIds() ?? [],
    };
  }

  private session(id: number): Session | undefined {
    for (const session of this.sessions) if (session.id === id) return session;
    return undefined;
  }

  /** The person at the computer allowed a waiting page (instead of typing its code there). */
  approve(id: number): void {
    this.session(id)?.approve();
  }

  deny(id: number): void {
    const session = this.session(id);
    if (!session) return;
    this.denied.set(session.origin, Date.now() + DENY_COOLDOWN_MS);
    session.deny('Denied at the computer.');
  }

  isDenied(origin: string): boolean {
    const until = this.denied.get(origin);
    if (until === undefined) return false;
    if (Date.now() < until) return true;
    this.denied.delete(origin);
    return false;
  }

  /** Takes a page's permission away and disconnects it. */
  revoke(origin: string): void {
    this.config.revoke(origin);
    for (const session of [...this.sessions]) if (session.origin === origin) session.deny('Permission revoked at the computer.');
    this.record(`Revoked ${short(origin)}.`);
  }
}

interface Conn {
  socket: Socket | undefined;
  /** A connection to the agent's own MQTT broker, in place of a socket. */
  mqtt?: MqttConnection;
  /** The page closed it (or refused it): send it nothing more. */
  done: boolean;
  /** Accepted connections: the first bytes, to answer an HTTP request after a refusal. */
  head?: Buffer;
  refused?: boolean;
  error?: string;
}

interface Listener {
  readonly server: NetServer;
  readonly name?: string;
  readonly lan: boolean;
  port: number;
  urls: string[];
}

function describe(error: unknown): string {
  const known = error as { code?: string; message?: string };
  if (known.code === 'ECONNREFUSED') return 'connection refused';
  if (known.code === 'ENOTFOUND') return 'host not found';
  if (known.code === 'ETIMEDOUT') return 'timed out';
  return known.message ?? String(error);
}

/** A page's label for something it opened, as the window shows it. */
function label(name: unknown): string | undefined {
  return typeof name === 'string' && name ? name.slice(0, 40) : undefined;
}

interface ServedLink {
  kind: 'tcp';
  port: number;
  name?: string;
  server: NetServer;
  peers: Set<Socket>;
}

type SerialLink = { kind: 'com'; path: string; name?: string; handle?: SerialHandle } | ServedLink;

const HTTP_METHOD = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) /;
const text = new TextDecoder();

/** One page's connection to the agent and everything it opened. */
class Session {
  readonly id: number;
  readonly since = Date.now();
  private state: SessionView['state'] = 'hello';
  private pairing: { code: string; expires: number; tries: number } | undefined;
  private readonly listeners = new Map<number, Listener>();
  private readonly conns = new Map<number, Conn>();
  private readonly udp = new Map<string, UdpSocket>();
  private readonly serial = new Map<number, SerialLink>();
  private nextConn = 0;
  private paused = false;
  private disposed = false;
  private appWindowAt = -Infinity;
  private mqtt: MqttPageClient | undefined;

  constructor(
    private readonly agent: Agent,
    private readonly ws: ServerWebSocket<SessionData>,
  ) {
    this.id = agent.newSessionId();
  }

  get origin(): string {
    return this.ws.data.origin;
  }

  private get ready(): boolean {
    return this.state === 'ready';
  }

  view(): SessionView {
    return {
      id: this.id,
      origin: this.origin,
      state: this.state,
      ...(this.pairing ? { code: this.pairing.code } : {}),
      since: this.since,
      listeners: [...this.listeners].map(([id, l]) => ({ id, ...(l.name ? { name: l.name } : {}), port: l.port, lan: l.lan, urls: l.urls })),
      connections: this.conns.size,
      serial: [...this.serial].map(([link, s]) => ({
        link,
        ...(s.name ? { name: s.name } : {}),
        target: s.kind === 'com' ? s.path : `localhost:${s.port}`,
        ...(s.kind === 'tcp' ? { peers: s.peers.size } : {}),
      })),
    };
  }

  private send(message: AgentMessage): void {
    if (!this.disposed) this.ws.send(JSON.stringify(message));
  }

  /** Bytes for the page; when the WebSocket backs up, real sockets pause until it drains. */
  private sendBytes(frame: Uint8Array): void {
    if (this.disposed) return;
    if (this.ws.send(frame) === -1 && !this.paused) {
      this.paused = true;
      for (const conn of this.conns.values()) conn.socket?.pause();
    }
  }

  drain(): void {
    if (!this.paused) return;
    this.paused = false;
    for (const conn of this.conns.values()) conn.socket?.resume();
  }

  private detail(text: string): void {
    this.agent.record(`${short(this.origin)}: ${text}`, { detail: true });
  }

  receive(message: string | Buffer): void {
    if (typeof message !== 'string') {
      if (!this.ready) return;
      const frame = decodeFrame(message);
      if (frame?.kind === 'tcp') this.write(frame.conn, frame.bytes);
      else if (frame?.kind === 'udp') void this.sendUdp(frame);
      else if (frame?.kind === 'serial') this.serialWrite(frame.link, frame.bytes);
      return;
    }
    let parsed: ClientMessage;
    try {
      parsed = JSON.parse(message) as ClientMessage;
    } catch {
      this.send({ t: 'error', message: 'Not JSON.' });
      return;
    }
    if (parsed.t === 'hello') return this.hello(parsed.v);
    if (parsed.t === 'pair') return this.pair(String(parsed.code));
    if (!this.ready) {
      this.send({ t: 'error', message: 'This page is not paired with the agent yet.' });
      return;
    }
    switch (parsed.t) {
      case 'scan':
        this.agent.scan().then(
          (networks) => this.send({ t: 'scan-result', id: parsed.id, networks }),
          (error: Error) => this.send({ t: 'error', id: parsed.id, message: error.message }),
        );
        return;
      case 'listen':
        return this.listen(parsed.id, parsed.port, parsed.lan, label(parsed.name));
      case 'unlisten':
        return this.unlisten(parsed.id);
      case 'dial':
        void this.dial(parsed.conn, parsed.host, parsed.port, parsed.tls);
        return;
      case 'refuse':
        return this.refuse(parsed.conn);
      case 'close':
        return this.close(parsed.conn);
      case 'serial-list':
        return void this.serialList(parsed.id);
      case 'serial-open':
        return void this.serialOpen(parsed.link, parsed.path, parsed.baud, label(parsed.name));
      case 'serial-serve':
        return this.serialServe(parsed.link, parsed.port, label(parsed.name));
      case 'serial-baud':
        return this.serialBaud(parsed.link, parsed.baud);
      case 'serial-signals':
        return this.serialSignals(parsed.link, parsed.dtr, parsed.rts);
      case 'serial-close':
        return this.serialClose(parsed.link);
      case 'app-window':
        return void this.appWindow(parsed.id, parsed.path, parsed.shortcut, parsed.icon);
      case 'mqtt-subscribe':
      case 'mqtt-unsubscribe':
      case 'mqtt-publish':
        return this.mqttRequest(parsed);
      default:
        this.send({ t: 'error', message: `Unknown message "${(parsed as { t: string }).t}".` });
    }
  }

  // ---- Pairing

  private hello(version: number): void {
    if (version !== PROTOCOL_VERSION) {
      this.send({ t: 'error', message: `This agent speaks protocol ${PROTOCOL_VERSION}, the page ${version}: update ${version > PROTOCOL_VERSION ? APP_NAME : 'the page'}.` });
      this.ws.close(1002, 'protocol version');
      return;
    }
    if (this.state !== 'hello') return;
    if (this.agent.isDenied(this.origin)) {
      this.deny('Denied at the computer: try again in a minute.', false);
      return;
    }
    if (this.agent.config.isApproved(this.origin)) this.becomeReady();
    else this.startPairing();
  }

  private startPairing(): void {
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0]! % 1_000_000).padStart(6, '0');
    this.pairing = { code, expires: Date.now() + PAIR_TTL_MS, tries: 0 };
    this.state = 'pairing';
    if (this.agent.options.onPairingCode) this.agent.options.onPairingCode(this.origin, code);
    else (this.agent.options.log ?? console.log)(`\n  ${this.origin} asks to use ${APP_NAME}.\n  If that is your page, type this code there:  ${code}\n`);
    this.agent.record(`${short(this.origin)} asks to connect.`, { level: 'warning', detail: true });
    this.send({ t: 'pair-required' });
  }

  private pair(code: string): void {
    if (this.state !== 'pairing') return;
    const pairing = this.pairing;
    if (!pairing || Date.now() > pairing.expires) {
      this.send({ t: 'pair-failed', message: 'The code expired: here is a new one.' });
      this.startPairing();
      return;
    }
    if (code.trim() !== pairing.code) {
      pairing.tries++;
      if (pairing.tries >= PAIR_TRIES) {
        this.send({ t: 'pair-failed', message: 'Too many wrong codes: here is a new one.' });
        this.startPairing();
      } else this.send({ t: 'pair-failed', message: 'Wrong code.' });
      return;
    }
    this.approve();
  }

  /** Paired: by the code, or by Allow in the agent's window. */
  approve(): void {
    if (this.state !== 'pairing') return;
    this.pairing = undefined;
    this.agent.config.approve(this.origin);
    this.agent.record(`Paired with ${short(this.origin)}.`);
    this.becomeReady();
  }

  /** Turns the page away for good: its client stops reconnecting. */
  deny(reason: string, announce = true): void {
    this.pairing = undefined;
    this.send({ t: 'pair-failed', message: reason });
    if (announce) this.agent.record(`${short(this.origin)}: ${reason}`, { level: 'warning' });
    this.ws.close(CLOSE_DENIED, 'denied');
  }

  private becomeReady(): void {
    this.state = 'ready';
    this.agent.record(`${short(this.origin)} connected.`);
    this.send({
      t: 'ready',
      v: PROTOCOL_VERSION,
      version: this.agent.version,
      platform: process.platform,
      addresses: lanAddresses(),
      features: this.agent.features(),
    });
  }

  // ---- Listening: connections from the real network to the sketch

  private listen(id: number, port: number, wantsLan: boolean, name: string | undefined): void {
    if (this.listeners.has(id)) return this.send({ t: 'error', id, message: `Listener ${id} exists.` });
    if (this.listeners.size >= MAX_LISTENERS) return this.send({ t: 'error', id, message: 'Too many listeners.' });
    if (!Number.isInteger(port) || port < 0 || port > 65535 || (port !== 0 && port === this.agent.port)) {
      return this.send({ t: 'error', id, message: `Cannot listen on port ${port}.` });
    }
    const lan = wantsLan && this.agent.allowLan;
    const server = createServer((socket) => this.accept(id, socket));
    const listener: Listener = { server, ...(name ? { name } : {}), lan, port, urls: [] };
    this.listeners.set(id, listener);
    server.once('error', (error: NodeJS.ErrnoException) => {
      this.listeners.delete(id);
      const message = error.code === 'EADDRINUSE' ? `Port ${port} is already in use.` : describe(error);
      this.send({ t: 'error', id, message });
      this.agent.changed();
    });
    server.listen({ port, host: lan ? '0.0.0.0' : '127.0.0.1' }, () => {
      const actual = (server.address() as { port: number }).port;
      listener.port = actual;
      listener.urls = [`http://localhost:${actual}`, ...(lan ? lanAddresses().map((address) => `http://${address}:${actual}`) : [])];
      this.agent.record(`${short(this.origin)}: ${name ?? 'a board'} on port ${actual}${lan ? ', open to the network' : ''}.`);
      this.send({ t: 'listening', id, port: actual, urls: listener.urls });
    });
  }

  private unlisten(id: number): void {
    const listener = this.listeners.get(id);
    if (!listener) return;
    this.listeners.delete(id);
    listener.server.close();
    this.agent.changed();
  }

  private accept(listener: number, socket: Socket): void {
    if (this.conns.size >= MAX_CONNECTIONS || this.disposed) {
      socket.destroy();
      return;
    }
    const conn = (this.nextConn += 2);
    const record: Conn = { socket, done: false };
    this.conns.set(conn, record);
    socket.setNoDelay(true);
    if (this.paused) socket.pause();
    socket.on('data', (bytes: Buffer) => {
      record.head ??= bytes;
      if (record.refused) this.answerRefused(record);
      else if (!record.done) this.sendBytes(encodeTcp(conn, bytes));
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      if (this.conns.get(conn) === record) this.conns.delete(conn);
      if (!record.done) this.send({ t: 'closed', conn });
      this.agent.changed();
    });
    const name = this.listeners.get(listener)?.name;
    this.detail(`${socket.remoteAddress?.replace(/^::ffff:/, '')} opened ${name ?? 'a board'}.`);
    this.send({ t: 'accepted', listener, conn, remote: socket.remoteAddress ?? '' });
  }

  /** Nothing in the sketch takes the connection: an HTTP request gets a page saying why. */
  private refuse(conn: number): void {
    const record = this.conns.get(conn);
    if (!record?.socket) return;
    record.done = true;
    record.refused = true;
    this.conns.delete(conn);
    if (record.head) this.answerRefused(record);
    else setTimeout(() => record.socket?.destroy(), REFUSE_WAIT_MS).unref();
  }

  private answerRefused(record: Conn): void {
    const socket = record.socket;
    if (!socket || socket.destroyed) return;
    if (!record.head || !HTTP_METHOD.test(record.head.toString('latin1', 0, 8))) {
      socket.destroy();
      return;
    }
    const body =
      'The simulated ESP32 did not answer: it is not on a WiFi network yet, ' +
      'or its sketch has no server on this port.\n';
    socket.end(`HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
  }

  // ---- Dialing: connections from the sketch to the real network

  /** Resolves a name to one address, refusing loopback unless allowed. */
  private async resolve(host: string, family?: 4): Promise<string> {
    const address = isIP(host) ? host : (await lookup(host, family ? { family } : {})).address;
    if (!this.agent.allowLoopback && isLoopback(address)) {
      throw new Error(`${host} is this computer: use its LAN address (or allow localhost in ${APP_NAME}).`);
    }
    return address;
  }

  private async dial(conn: number, host: string, port: number, tls: boolean): Promise<void> {
    if (conn % 2 !== 1 || this.conns.has(conn)) return this.send({ t: 'closed', conn, error: 'bad connection id' });
    if (this.conns.size >= MAX_CONNECTIONS) return this.send({ t: 'closed', conn, error: 'too many connections' });
    if (!Number.isInteger(port) || port < 1 || port > 65535) return this.send({ t: 'closed', conn, error: `bad port ${port}` });
    if (typeof host === 'string' && host.toLowerCase() === BROKER_HOST) {
      if (!this.agent.broker) return this.send({ t: 'closed', conn, error: `${APP_NAME}'s MQTT broker is turned off.` });
      return this.dialBroker(conn, port, tls);
    }
    const record: Conn = { socket: undefined, done: false };
    this.conns.set(conn, record);
    let address: string;
    try {
      address = await this.resolve(host);
    } catch (error) {
      this.conns.delete(conn);
      this.detail(`${host}:${port} refused: ${describe(error)}`);
      if (!record.done) this.send({ t: 'closed', conn, error: describe(error) });
      return;
    }
    if (record.done || this.disposed) return;
    this.detail(`connecting to ${host}:${port}${tls ? ' (TLS)' : ''}`);
    const socket = tls
      ? tlsConnect({ host: address, port, ...(isIP(host) ? {} : { servername: host }) })
      : netConnect({ host: address, port });
    record.socket = socket;
    socket.setTimeout(DIAL_TIMEOUT_MS, () => socket.destroy(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })));
    socket.once(tls ? 'secureConnect' : 'connect', () => {
      socket.setTimeout(0);
      socket.setNoDelay(true);
      if (this.paused) socket.pause();
      if (!record.done) this.send({ t: 'dialed', conn });
      this.agent.changed();
    });
    socket.on('data', (bytes: Buffer) => {
      if (!record.done) this.sendBytes(encodeTcp(conn, bytes));
    });
    socket.on('error', (error) => (record.error = describe(error)));
    socket.on('close', () => {
      if (this.conns.get(conn) === record) this.conns.delete(conn);
      if (!record.done) this.send({ t: 'closed', conn, ...(record.error ? { error: record.error } : {}) });
      this.agent.changed();
    });
  }

  /** broker.kahraba: the connection goes to the agent's broker, with no socket in between. */
  private dialBroker(conn: number, port: number, tls: boolean): void {
    if (port !== BROKER_PORT || tls) {
      return this.send({ t: 'closed', conn, error: `${BROKER_HOST} takes MQTT on port ${BROKER_PORT}, without TLS.` });
    }
    const record: Conn = { socket: undefined, done: false };
    record.mqtt = this.agent.broker!.connect({
      send: (bytes) => {
        if (!record.done) this.sendBytes(encodeTcp(conn, bytes));
      },
      close: () => {
        if (this.conns.get(conn) === record) this.conns.delete(conn);
        if (!record.done) this.send({ t: 'closed', conn });
        record.done = true;
        this.agent.changed();
      },
    });
    this.conns.set(conn, record);
    this.detail(`connecting to the MQTT broker`);
    this.send({ t: 'dialed', conn });
    this.agent.changed();
  }

  private write(conn: number, bytes: Uint8Array): void {
    const record = this.conns.get(conn);
    if (!record || record.done) return;
    if (record.mqtt) record.mqtt.receive(bytes);
    else record.socket?.write(bytes);
  }

  /** The sketch closed it: finish sending, then let go. */
  private close(conn: number): void {
    const record = this.conns.get(conn);
    if (!record) return;
    record.done = true;
    this.conns.delete(conn);
    this.agent.changed();
    record.mqtt?.closed();
    const socket = record.socket;
    if (!socket) return;
    socket.end();
    setTimeout(() => socket.destroy(), 10_000).unref();
  }

  // ---- UDP

  private async sendUdp(frame: UdpFrame): Promise<void> {
    const key = `${frame.link}:${frame.localPort}`;
    let socket = this.udp.get(key);
    if (!socket) {
      if (this.udp.size >= MAX_UDP_SOCKETS) return;
      const created = createSocket('udp4');
      socket = created;
      this.udp.set(key, created);
      created.on('error', () => {
        created.close();
        this.udp.delete(key);
      });
      created.on('listening', () => created.setBroadcast(true));
      created.on('message', (bytes, from) => {
        this.sendBytes(encodeUdp({ link: frame.link, localPort: frame.localPort, host: from.address, remotePort: from.port, bytes }));
      });
      created.bind(0);
    }
    try {
      const address = await this.resolve(frame.host, 4);
      if (!this.disposed) socket.send(frame.bytes, frame.remotePort, address);
    } catch (error) {
      this.detail(`UDP to ${frame.host}:${frame.remotePort} dropped: ${describe(error)}`);
    }
  }

  // ---- Serial: COM ports, and serial links served as TCP ports

  private async serialList(id: number): Promise<void> {
    const backend = this.agent.serial;
    if (!backend || !this.agent.allowSerial) return this.send({ t: 'serial-ports', id, ports: [] });
    try {
      this.send({ t: 'serial-ports', id, ports: await backend.list() });
    } catch (error) {
      this.send({ t: 'error', id, message: describe(error) });
    }
  }

  /** A link id the page may use now; otherwise says why not. */
  private freeLink(link: number): boolean {
    let error: string | undefined;
    if (!Number.isInteger(link) || link < 1 || link > 0xffff) error = 'bad link id';
    else if (this.serial.has(link)) error = `link ${link} is open`;
    else if (this.serial.size >= MAX_SERIAL) error = 'too many serial links';
    if (error) this.send({ t: 'serial-closed', link, error });
    return !error;
  }

  private async serialOpen(link: number, path: string, baud: number, name: string | undefined): Promise<void> {
    if (!this.freeLink(link)) return;
    const backend = this.agent.serial;
    if (!backend) return this.send({ t: 'serial-closed', link, error: `${APP_NAME} cannot open COM ports on this system.` });
    if (!this.agent.allowSerial) return this.send({ t: 'serial-closed', link, error: `COM ports are turned off in ${APP_NAME}'s settings.` });
    if (!validComPath(path)) return this.send({ t: 'serial-closed', link, error: `${String(path)} is not a COM port.` });
    if (!validBaud(baud)) return this.send({ t: 'serial-closed', link, error: `${String(baud)} is not a baud rate.` });
    const record: SerialLink = { kind: 'com', path: path.toUpperCase(), ...(name ? { name } : {}) };
    this.serial.set(link, record);
    let handle: SerialHandle;
    try {
      handle = await backend.open(record.path, baud);
    } catch (error) {
      if (this.serial.get(link) === record) this.serial.delete(link);
      this.send({ t: 'serial-closed', link, error: describe(error) });
      this.agent.changed();
      return;
    }
    // Closed (or the page left) while it was opening.
    if (this.serial.get(link) !== record || this.disposed) return handle.close();
    record.handle = handle;
    handle.onData = (bytes) => this.sendBytes(encodeSerial(link, bytes));
    handle.onClose = (error) => {
      if (this.serial.get(link) === record) this.serial.delete(link);
      this.agent.record(`${short(this.origin)}: ${error}`, { level: 'warning' });
      this.send({ t: 'serial-closed', link, error });
    };
    this.agent.record(`${short(this.origin)}: ${name ?? 'a part'} on ${record.path} at ${baud} baud.`);
    this.send({ t: 'serial-opened', link });
  }

  private serialServe(link: number, port: number, name: string | undefined): void {
    if (!this.freeLink(link)) return;
    if (!Number.isInteger(port) || port < 0 || port > 65535) return this.send({ t: 'serial-closed', link, error: `bad port ${port}` });
    const server = createServer((socket) => this.serialPeer(link, record, socket));
    const record: ServedLink = { kind: 'tcp', port, ...(name ? { name } : {}), server, peers: new Set() };
    this.serial.set(link, record);
    const listen = (wanted: number) => server.listen({ port: wanted, host: '127.0.0.1' });
    server.on('error', (error: NodeJS.ErrnoException) => {
      // The wanted port is taken (another part, another program): any free one.
      if (error.code === 'EADDRINUSE' && record.port !== 0 && !server.listening) {
        record.port = 0;
        return listen(0);
      }
      if (this.serial.get(link) === record) this.serial.delete(link);
      this.send({ t: 'serial-closed', link, error: describe(error) });
      this.agent.changed();
    });
    server.on('listening', () => {
      if (this.serial.get(link) !== record) return void server.close();
      record.port = (server.address() as { port: number }).port;
      this.agent.record(`${short(this.origin)}: ${name ?? 'a part'} on localhost:${record.port}.`);
      this.send({ t: 'serial-opened', link, port: record.port });
    });
    listen(port);
  }

  private serialPeer(link: number, record: ServedLink, socket: Socket): void {
    if (this.serial.get(link) !== record || record.peers.size >= MAX_SERIAL_PEERS) {
      socket.destroy();
      return;
    }
    record.peers.add(socket);
    socket.setNoDelay(true);
    socket.on('data', (bytes: Buffer) => this.sendBytes(encodeSerial(link, bytes)));
    socket.on('error', () => {});
    socket.on('close', () => {
      if (!record.peers.delete(socket) || this.serial.get(link) !== record) return;
      this.send({ t: 'serial-peers', link, peers: record.peers.size });
      this.agent.changed();
    });
    this.detail(`a program connected to localhost:${record.port}.`);
    this.send({ t: 'serial-peers', link, peers: record.peers.size });
    this.agent.changed();
  }

  private serialWrite(link: number, bytes: Uint8Array): void {
    const record = this.serial.get(link);
    if (record?.kind === 'com') record.handle?.write(bytes);
    else if (record?.kind === 'tcp') for (const peer of record.peers) peer.write(bytes);
  }

  private serialBaud(link: number, baud: number): void {
    const record = this.serial.get(link);
    if (record?.kind === 'com' && validBaud(baud)) record.handle?.setBaud(baud);
  }

  private serialSignals(link: number, dtr: unknown, rts: unknown): void {
    const record = this.serial.get(link);
    if (record?.kind !== 'com') return;
    record.handle?.setSignals({
      ...(typeof dtr === 'boolean' && { dtr }),
      ...(typeof rts === 'boolean' && { rts }),
    });
  }

  private serialClose(link: number): void {
    const record = this.serial.get(link);
    if (!record) return;
    this.serial.delete(link);
    this.endSerial(record);
    this.agent.changed();
  }

  private endSerial(record: SerialLink): void {
    if (record.kind === 'com') record.handle?.close();
    else {
      record.server.close();
      for (const peer of record.peers) peer.destroy();
    }
  }

  // ---- App window: the page's site without the person's extensions

  private async appWindow(id: number, path: unknown, shortcut: unknown, iconPath: unknown): Promise<void> {
    const openApp = this.agent.options.openApp;
    if (!openApp) return this.send({ t: 'error', id, message: `This ${APP_NAME} cannot open windows.` });
    const url = appWindowUrl(this.origin, path);
    if (!url) return this.send({ t: 'error', id, message: `${String(path)} is not a path on ${short(this.origin)}.` });
    const now = Date.now();
    if (now < this.appWindowAt + APP_WINDOW_COOLDOWN_MS) return this.send({ t: 'error', id, message: 'A window is opening already.' });
    this.appWindowAt = now;
    const name = shortcutName(shortcut);
    // A bad icon path costs the shortcut its icon, not the window.
    const icon = name && iconPath !== undefined ? appWindowUrl(this.origin, iconPath) : undefined;
    try {
      const done = await openApp({ url, origin: this.origin, ...(name ? { shortcut: name } : {}), ...(icon ? { icon } : {}) });
      this.agent.record(`${short(this.origin)} opened in its own window${done.shortcut ? `, with "${name}" on the desktop` : ''}.`);
      this.send({ t: 'app-window-opened', id, shortcut: done.shortcut });
    } catch (error) {
      this.send({ t: 'error', id, message: describe(error) });
    }
  }

  // ---- MQTT: the page on the agent's broker

  private mqttRequest(message: Extract<ClientMessage, { t: 'mqtt-subscribe' | 'mqtt-unsubscribe' | 'mqtt-publish' }>): void {
    const broker = this.agent.broker;
    if (!broker) return this.send({ t: 'error', id: message.id, message: `This ${APP_NAME} has no MQTT broker.` });
    if (!this.mqtt) {
      this.mqtt = broker.page((topic, payload, retain) => this.send({ t: 'mqtt-message', topic, payload: text.decode(payload), retain }));
      this.send({ t: 'mqtt-clients', clients: broker.clientIds() });
    }
    let error: string | undefined;
    if (message.t === 'mqtt-subscribe') error = this.mqtt.subscribe(message.filter);
    else if (message.t === 'mqtt-unsubscribe') this.mqtt.unsubscribe(message.filter);
    else error = this.mqtt.publish(message.topic, message.payload, message.retain);
    this.send(error ? { t: 'error', id: message.id, message: error } : { t: 'mqtt-ok', id: message.id });
  }

  /** Asks the page to connect again, to learn what the agent offers now. */
  reconnect(): void {
    if (this.state !== 'ready' || this.disposed) return;
    this.mqtt = undefined;
    this.ws.close(1012, 'settings changed');
  }

  /** Who is on the broker now, for a page that uses it. */
  mqttClients(clients: string[]): void {
    if (this.mqtt && this.ready) this.send({ t: 'mqtt-clients', clients });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.ready) this.agent.record(`${short(this.origin)} disconnected.`);
    this.mqtt?.close();
    this.mqtt = undefined;
    for (const listener of this.listeners.values()) listener.server.close();
    for (const conn of this.conns.values()) {
      conn.socket?.destroy();
      conn.mqtt?.closed();
    }
    for (const socket of this.udp.values()) socket.close();
    for (const record of this.serial.values()) this.endSerial(record);
    this.listeners.clear();
    this.conns.clear();
    this.udp.clear();
    this.serial.clear();
  }
}
