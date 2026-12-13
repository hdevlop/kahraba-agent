/**
 * The page's side of Kahraba Agent: connects to the agent on this computer and wires simulated
 * boards (@hdevlop/esp32-wasm) to it. Runs in browsers; no Node or Bun APIs.
 *
 *   const agent = new KahrabaAgent();
 *   if ((await agent.connect()) === 'pairing') await agent.pair(codeTheUserTyped);
 *   const link = agent.link({ fallback: { tcpConnect: httpOverFetch() } });
 *   const board = await Esp32Board.load(wasm, { ...host, ...link.hooks }, {
 *     networks: toWifiNetworks(await agent.scan()),
 *   });
 *   link.attach(board);
 *   const site = await link.expose({ port: 80, lan: true }); // site.urls
 *
 * Serial (agents from 0.3): a part's UART on a real COM port, or on a TCP port for programs.
 *
 *   if (agent.supports('serial')) {
 *     const ports = await agent.serialPorts();          // [{ path: 'COM5', label, kind }]
 *     const com = await agent.openSerial('COM5', 9600);  // com.write(bytes), com.onData
 *   }
 *   const tcp = await agent.serveSerial({ port: 7001 }); // tcp.port: pyserial socket://localhost:7001
 *
 * A window without the person's extensions (agents from 0.5, on Windows):
 *
 *   if (agent.supports('app-window')) await agent.openAppWindow('/editor', { shortcut: 'My app' });
 *
 * MQTT (agents from 0.6): sketches connect to broker.kahraba:1883, and the page joins too.
 *
 *   agent.onMqttMessage = ({ topic, payload }) => show(topic, payload);
 *   await agent.mqttSubscribe('kahrabalab/#');
 *   await agent.mqttPublish('kahrabalab/esp32-led/set', 'ON');
 */

import { APP_NAME, COMMAND } from './brand.js';
import {
  BROKER_HOST,
  BROKER_PORT,
  decodeFrame,
  CLOSE_DENIED,
  DEFAULT_PORT,
  encodeSerial,
  encodeTcp,
  encodeUdp,
  PROTOCOL_VERSION,
  type AgentFeature,
  type AgentMessage,
  type ClientMessage,
  type ReadyInfo,
  type SerialPortInfo,
  type ScannedNetwork,
  type UdpFrame,
} from './protocol.js';

export { BROKER_HOST, BROKER_PORT, DEFAULT_PORT, PROTOCOL_VERSION, percentToDbm } from './protocol.js';
export type { AgentFeature, ReadyInfo, ScannedNetwork, SerialPortInfo } from './protocol.js';

// ---- The parts of @hdevlop/esp32-wasm used here, by shape (Esp32Socket, UdpPacket, Esp32Board).

export interface SocketLike {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
  readonly state: 'connecting' | 'open' | 'closed';
  accept(): void;
  refuse(): void;
  send(data: Uint8Array | string): void;
  close(): void;
  onData?: ((bytes: Uint8Array) => void) | undefined;
  onClose?: (() => void) | undefined;
}

export interface UdpPacketLike {
  readonly fromPort: number;
  readonly host: string;
  readonly port: number;
  readonly bytes: Uint8Array;
}

export interface LinkedBoard {
  connect(port: number): SocketLike | undefined;
  deliverUdp(toPort: number, fromHost: string, fromPort: number, data: Uint8Array): void;
}

/** The Esp32Host callbacks a link provides. */
export interface NetworkHooks {
  tcpConnect(socket: SocketLike): void;
  udpSend(packet: UdpPacketLike): boolean;
}

/** WifiNetwork's shape. */
export interface WifiNetworkLike {
  readonly ssid: string;
  readonly password?: string;
  readonly rssi?: number;
  readonly channel?: number;
  readonly bssid?: string;
}

/**
 * Scan results as the board's networks: one per name (the strongest), with the passwords the
 * person gave. A secured network without one shows as open, and joins without a password.
 */
export function toWifiNetworks(scanned: readonly ScannedNetwork[], passwords: Readonly<Record<string, string>> = {}): WifiNetworkLike[] {
  const best = new Map<string, ScannedNetwork>();
  for (const network of scanned) {
    const known = best.get(network.ssid);
    if (network.ssid && (!known || known.rssi < network.rssi)) best.set(network.ssid, network);
  }
  return [...best.values()].map((network) => {
    const password = passwords[network.ssid];
    return {
      ssid: network.ssid,
      rssi: network.rssi,
      ...(network.channel !== undefined ? { channel: network.channel } : {}),
      ...(network.bssid !== undefined ? { bssid: network.bssid } : {}),
      ...(password !== undefined ? { password } : {}),
    };
  });
}

// ---- The agent connection

export type AgentStatus = 'offline' | 'connecting' | 'pairing' | 'ready';

export interface KahrabaAgentOptions {
  /** Default ws://127.0.0.1:47321. */
  readonly url?: string;
  /**
   * Keep reconnecting while the agent is away (started later, restarted): true for every 3 s,
   * or the interval in ms. Listeners come back on their ports once it is back.
   */
  readonly reconnect?: boolean | number;
  /** A WebSocket constructor other than the global one. */
  readonly WebSocket?: new (url: string) => WebSocket;
}

interface ConnHandler {
  dialed(): void;
  data(bytes: Uint8Array): void;
  closed(error?: string): void;
}

/** A message on the agent's MQTT broker, as the page gets it. */
export interface MqttMessage {
  readonly topic: string;
  /** The payload as text (UTF-8). */
  readonly payload: string;
  /** A retained message, sent because the page subscribed. */
  readonly retain: boolean;
}

interface Pending {
  resolve(message: AgentMessage): void;
  reject(error: Error): void;
}

export class KahrabaAgent {
  status: AgentStatus = 'offline';
  /** What the agent told about itself once ready. */
  info: ReadyInfo | undefined;
  /**
   * Set when the person at the computer denied this page or revoked it: the client stopped
   * reconnecting; connect() again to ask anew.
   */
  denied: string | undefined;
  onStatus: ((status: AgentStatus) => void) | undefined;
  /** A message the page's MQTT subscriptions took (see mqttSubscribe). */
  onMqttMessage: ((message: MqttMessage) => void) | undefined;
  /** The client ids on the agent's broker changed (see mqttClients). */
  onMqttClients: ((clients: readonly string[]) => void) | undefined;
  /** Who is on the agent's broker (boards, programs), once the page has used it. */
  mqttClients: readonly string[] = [];
  readonly url: string;

  private ws: WebSocket | undefined;
  private lastRefusal: string | undefined;
  private wanted = false;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private nextId = 1;
  private nextConn = 1;
  private nextLink = 1;
  private readonly requests = new Map<number, Pending>();
  private readonly conns = new Map<number, ConnHandler>();
  private readonly listeners = new Map<number, Exposure>();
  private readonly links = new Map<number, BoardLink>();
  private readonly serial = new Map<number, SerialLink>();
  private nextSerial = 1;
  /** Subscribed again whenever the agent comes back. */
  private readonly mqttFilters = new Set<string>();
  private connecting: { resolve(status: 'ready' | 'pairing'): void; reject(error: Error): void }[] = [];
  private pairing: { resolve(): void; reject(error: Error): void } | undefined;
  /** What waits for the connection being opened: run once it is ready, or once it is not. */
  private waiting: { ready(): void; away(): void }[] = [];

  constructor(private readonly options: KahrabaAgentOptions = {}) {
    this.url = options.url ?? `ws://127.0.0.1:${DEFAULT_PORT}`;
  }

  /**
   * Connects; resolves 'ready', or 'pairing' when this page has to be approved first (then call
   * pair() with the code the agent shows). Rejects when no agent answers.
   */
  connect(): Promise<'ready' | 'pairing'> {
    this.wanted = true;
    this.denied = undefined;
    this.lastRefusal = undefined;
    if (this.status === 'ready' || this.status === 'pairing') return Promise.resolve(this.status);
    const promise = new Promise<'ready' | 'pairing'>((resolve, reject) => this.connecting.push({ resolve, reject }));
    if (this.status === 'offline') this.open();
    return promise;
  }

  /** Sends the code the agent showed; resolves once paired, rejects on a wrong code. */
  pair(code: string): Promise<void> {
    if (this.status === 'ready') return Promise.resolve();
    if (this.status !== 'pairing') return Promise.reject(new Error('The agent is not asking for a code.'));
    this.pairing?.reject(new Error('Superseded by another code.'));
    const promise = new Promise<void>((resolve, reject) => (this.pairing = { resolve, reject }));
    this.send({ t: 'pair', code });
    return promise;
  }

  /** The WiFi networks this computer sees. */
  async scan(): Promise<ScannedNetwork[]> {
    const id = this.nextId++;
    const reply = await this.request({ t: 'scan', id }, id);
    return reply.t === 'scan-result' ? reply.networks : [];
  }

  /** Whether the connected agent can do `feature` (false while not ready). */
  supports(feature: AgentFeature): boolean {
    return this.status === 'ready' && (this.info?.features?.includes(feature) ?? false);
  }

  /** This computer's COM ports (none when the agent cannot open them). */
  async serialPorts(): Promise<SerialPortInfo[]> {
    if (!this.supports('serial')) return [];
    const id = this.nextId++;
    const reply = await this.request({ t: 'serial-list', id }, id);
    return reply.t === 'serial-ports' ? reply.ports : [];
  }

  /**
   * Opens a COM port; rejects when it cannot (in use, unplugged...). `name` labels it in the
   * agent's window, e.g. the part's "USB1".
   */
  openSerial(path: string, baud: number, options: { name?: string } = {}): Promise<SerialLink> {
    const id = this.newSerialId();
    return this.startSerial(new SerialLink(this, id, path), {
      t: 'serial-open',
      link: id,
      path,
      baud,
      ...(options.name ? { name: options.name } : {}),
    });
  }

  /**
   * A serial link on a TCP port of this computer (localhost only): programs connect to it as
   * to a serial port over the network. `port` is the one wanted (a free one when taken).
   */
  serveSerial(options: { port?: number; name?: string } = {}): Promise<SerialLink> {
    const id = this.newSerialId();
    return this.startSerial(new SerialLink(this, id, 'tcp'), {
      t: 'serial-serve',
      link: id,
      port: options.port ?? 0,
      ...(options.name ? { name: options.name } : {}),
    });
  }

  /**
   * Opens `path` ("/editor") on this page's own site in a window of its own: a browser profile
   * of the agent's, without the person's extensions, so nothing else runs in the page (agents
   * from 0.5, see supports('app-window')). With `shortcut`, also puts a desktop shortcut by
   * that name which opens the same window; `icon`, a PNG's path on this site, is its icon.
   * Resolves whether the shortcut was made.
   */
  async openAppWindow(path: string, options: { shortcut?: string; icon?: string } = {}): Promise<{ shortcut: boolean }> {
    if (!this.supports('app-window')) throw new Error(`Update ${APP_NAME} to 0.5 or later.`);
    const id = this.nextId++;
    const reply = await this.request(
      {
        t: 'app-window',
        id,
        path,
        ...(options.shortcut ? { shortcut: options.shortcut } : {}),
        ...(options.icon ? { icon: options.icon } : {}),
      },
      id,
    );
    return { shortcut: reply.t === 'app-window-opened' && reply.shortcut };
  }

  /**
   * Subscribes to `filter` ("kahrabalab/#") on the agent's MQTT broker (agents from 0.6, see
   * supports('mqtt-broker')); onMqttMessage gets what it takes, retained messages first. Kept
   * across reconnects.
   */
  async mqttSubscribe(filter: string): Promise<void> {
    this.mqttFilters.add(filter);
    try {
      await this.mqttRequest({ t: 'mqtt-subscribe', id: this.nextId++, filter });
    } catch (error) {
      this.mqttFilters.delete(filter);
      throw error;
    }
  }

  async mqttUnsubscribe(filter: string): Promise<void> {
    this.mqttFilters.delete(filter);
    if (this.supports('mqtt-broker')) await this.mqttRequest({ t: 'mqtt-unsubscribe', id: this.nextId++, filter });
  }

  /** Publishes text to `topic` on the agent's MQTT broker; `retain` keeps it for later subscribers. */
  async mqttPublish(topic: string, payload: string, options: { retain?: boolean } = {}): Promise<void> {
    await this.mqttRequest({ t: 'mqtt-publish', id: this.nextId++, topic, payload, ...(options.retain ? { retain: true } : {}) });
  }

  /** Where sketches reach the broker. */
  get mqttBroker(): { host: string; port: number } {
    return { host: BROKER_HOST, port: BROKER_PORT };
  }

  private async mqttRequest(message: ClientMessage & { id: number }): Promise<void> {
    if (this.status === 'ready' && !this.supports('mqtt-broker')) {
      const [major = 0, minor = 0] = (this.info?.version ?? '').split('.').map(Number);
      const old = major === 0 && minor < 6;
      throw new Error(old ? `Update ${APP_NAME} to 0.6 or later.` : `${APP_NAME}'s MQTT broker is turned off.`);
    }
    await this.request(message, message.id);
  }

  private setMqttClients(clients: readonly string[]): void {
    this.mqttClients = clients;
    this.onMqttClients?.(clients);
  }

  private newSerialId(): number {
    // u16 ids, skipping any still open after a wrap.
    do this.nextSerial = (this.nextSerial % 0xffff) + 1;
    while (this.serial.has(this.nextSerial));
    return this.nextSerial;
  }

  private startSerial(link: SerialLink, message: ClientMessage): Promise<SerialLink> {
    if (this.status !== 'ready') return Promise.reject(new Error(`${APP_NAME} is not connected.`));
    this.serial.set(link.id, link);
    const opened = link.opening();
    this.send(message);
    return opened;
  }

  /** @internal */
  dropSerial(link: SerialLink): void {
    if (this.serial.get(link.id) === link) this.serial.delete(link.id);
  }

  /** A link for one board: pass link.hooks to Esp32Board.load, then link.attach(board). */
  link(options: { fallback?: Partial<NetworkHooks>; ntp?: 'board' | 'agent' } = {}): BoardLink {
    const link = new BoardLink(this, this.nextLink++, options);
    this.links.set(link.id, link);
    return link;
  }

  /** Disconnects for good (until connect() again). */
  close(): void {
    this.wanted = false;
    clearTimeout(this.retry);
    this.ws?.close();
    this.teardown(new Error('Closed.'));
  }

  // ---- Inside: for BoardLink and Exposure

  /** @internal */
  send(message: ClientMessage): void {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(message));
  }

  /** @internal */
  sendBinary(frame: Uint8Array): void {
    if (this.ws?.readyState === 1) this.ws.send(frame);
  }

  /** @internal */
  request(message: ClientMessage, id: number): Promise<AgentMessage> {
    if (this.status !== 'ready') return Promise.reject(new Error(`${APP_NAME} is not connected.`));
    return new Promise((resolve, reject) => {
      this.requests.set(id, { resolve, reject });
      this.send(message);
    });
  }

  /**
   * @internal Runs `ready` now that the agent is ready, or once the connection being opened
   * is; `away` when there is none, or it ends without being ready (offline, pairing).
   */
  whenReady(ready: () => void, away: () => void): void {
    if (this.status === 'ready') ready();
    else if (this.status === 'connecting') this.waiting.push({ ready, away });
    else away();
  }

  private settleWaiting(ready: boolean): void {
    const waiting = this.waiting;
    this.waiting = [];
    for (const waiter of waiting) (ready ? waiter.ready : waiter.away)();
  }

  /** @internal */
  newId(): number {
    return this.nextId++;
  }

  /** @internal Opens a connection id for a dial. */
  openConn(handler: ConnHandler): number {
    const conn = this.nextConn;
    this.nextConn += 2;
    this.conns.set(conn, handler);
    return conn;
  }

  /** @internal */
  adoptConn(conn: number, handler: ConnHandler): void {
    this.conns.set(conn, handler);
  }

  /** @internal The board's side closed it. */
  closeConn(conn: number): void {
    if (!this.conns.delete(conn)) return;
    this.send({ t: 'close', conn });
  }

  /** @internal */
  setListener(id: number, exposure: Exposure | undefined): void {
    if (exposure) this.listeners.set(id, exposure);
    else this.listeners.delete(id);
  }

  /** @internal */
  dropLink(link: BoardLink): void {
    this.links.delete(link.id);
  }

  // ---- The WebSocket

  private setStatus(status: AgentStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.onStatus?.(status);
  }

  private open(): void {
    clearTimeout(this.retry);
    this.setStatus('connecting');
    const Socket = this.options.WebSocket ?? WebSocket;
    let ws: WebSocket;
    try {
      ws = new Socket(this.url);
    } catch (error) {
      this.lost(error as Error);
      return;
    }
    this.ws = ws;
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION } satisfies ClientMessage));
    ws.onmessage = (event: MessageEvent) => {
      if (typeof event.data === 'string') this.receive(JSON.parse(event.data) as AgentMessage);
      else this.receiveFrame(new Uint8Array(event.data as ArrayBuffer));
    };
    ws.onclose = (event: CloseEvent) => {
      if (this.ws !== ws) return;
      if (event.code === CLOSE_DENIED) {
        this.wanted = false;
        this.denied = this.lastRefusal ?? 'Denied at the computer.';
        this.lost(new Error(this.denied));
      } else this.lost(new Error(`${APP_NAME} is not running at ${this.url}.`));
    };
  }

  private lost(error: Error): void {
    this.ws = undefined;
    this.teardown(error);
    const every = this.options.reconnect === true ? 3000 : typeof this.options.reconnect === 'number' ? this.options.reconnect : 0;
    if (this.wanted && every > 0) this.retry = setTimeout(() => this.open(), every);
  }

  private teardown(error: Error): void {
    this.setStatus('offline');
    this.info = undefined;
    for (const waiter of this.connecting) waiter.reject(error);
    this.connecting = [];
    this.pairing?.reject(error);
    this.pairing = undefined;
    for (const pending of this.requests.values()) pending.reject(error);
    this.requests.clear();
    const conns = [...this.conns.values()];
    this.conns.clear();
    for (const handler of conns) handler.closed('agent disconnected');
    const exposures = [...this.listeners.values()];
    this.listeners.clear();
    for (const exposure of exposures) exposure.lost();
    const serial = [...this.serial.values()];
    this.serial.clear();
    for (const link of serial) link.ended(`${APP_NAME} disconnected`);
    if (this.mqttClients.length) this.setMqttClients([]);
    this.settleWaiting(false);
  }

  private receive(message: AgentMessage): void {
    switch (message.t) {
      case 'ready': {
        const { t: _t, ...info } = message;
        this.info = info;
        // The subscriptions from before the agent went away, taken now: whatever onStatus
        // subscribes to sends its own subscribe.
        const resubscribe = [...this.mqttFilters];
        this.setStatus('ready');
        this.pairing?.resolve();
        this.pairing = undefined;
        for (const waiter of this.connecting) waiter.resolve('ready');
        this.connecting = [];
        for (const link of this.links.values()) link.reconnected();
        if (this.supports('mqtt-broker')) for (const filter of resubscribe) this.send({ t: 'mqtt-subscribe', id: this.nextId++, filter });
        this.settleWaiting(true);
        return;
      }
      case 'pair-required':
        this.setStatus('pairing');
        for (const waiter of this.connecting) waiter.resolve('pairing');
        this.connecting = [];
        this.settleWaiting(false);
        return;
      case 'pair-failed':
        this.lastRefusal = message.message;
        this.pairing?.reject(new Error(message.message));
        this.pairing = undefined;
        return;
      case 'scan-result':
      case 'serial-ports':
      case 'listening':
      case 'app-window-opened':
      case 'mqtt-ok':
        this.requests.get(message.id)?.resolve(message);
        this.requests.delete(message.id);
        return;
      case 'error':
        if (message.id !== undefined && this.requests.has(message.id)) {
          this.requests.get(message.id)?.reject(new Error(message.message));
          this.requests.delete(message.id);
        } else if (message.id !== undefined) {
          this.listeners.get(message.id)?.failed(message.message);
        } else console.warn(`${COMMAND}: ${message.message}`);
        return;
      case 'accepted': {
        const exposure = this.listeners.get(message.listener);
        if (exposure) exposure.link.incoming(message.conn, exposure);
        else this.send({ t: 'refuse', conn: message.conn });
        return;
      }
      case 'dialed':
        this.conns.get(message.conn)?.dialed();
        return;
      case 'closed': {
        const handler = this.conns.get(message.conn);
        this.conns.delete(message.conn);
        handler?.closed(message.error);
        return;
      }
      case 'serial-opened':
        this.serial.get(message.link)?.opened(message.port);
        return;
      case 'serial-peers':
        this.serial.get(message.link)?.setPeers(message.peers);
        return;
      case 'serial-closed': {
        const link = this.serial.get(message.link);
        this.serial.delete(message.link);
        link?.ended(message.error);
        return;
      }
      case 'mqtt-message':
        this.onMqttMessage?.({ topic: message.topic, payload: message.payload, retain: message.retain });
        return;
      case 'mqtt-clients':
        this.setMqttClients(message.clients);
        return;
    }
  }

  private receiveFrame(data: Uint8Array): void {
    const frame = decodeFrame(data);
    if (frame?.kind === 'tcp') this.conns.get(frame.conn)?.data(frame.bytes);
    else if (frame?.kind === 'udp') this.links.get(frame.link)?.deliver(frame);
    else if (frame?.kind === 'serial') this.serial.get(frame.link)?.onData?.(frame.bytes);
  }
}

// ---- One board

export class BoardLink {
  board: LinkedBoard | undefined;
  /** Pass these to Esp32Board.load (merged with the page's other callbacks). */
  readonly hooks: NetworkHooks;
  private readonly exposures = new Set<Exposure>();

  /** @internal */
  constructor(
    private readonly agent: KahrabaAgent,
    readonly id: number,
    private readonly options: { fallback?: Partial<NetworkHooks>; ntp?: 'board' | 'agent' },
  ) {
    this.hooks = {
      tcpConnect: (socket) => this.dial(socket),
      udpSend: (packet) => this.sendUdp(packet),
    };
  }

  /** The board these hooks belong to: needed for expose() and UDP replies. */
  attach(board: LinkedBoard): this {
    this.board = board;
    return this;
  }

  /**
   * Opens a real TCP port that leads to the sketch's `port` (default 80). `listenPort` 0 (the
   * default) picks a free one, kept across reconnects; `lan` lets phones and other computers
   * in, not only this one (unless the person turned that off in the agent). `name` labels it
   * in the agent's window, e.g. the board's "U1".
   */
  async expose(options: { port?: number; listenPort?: number; lan?: boolean; name?: string } = {}): Promise<Exposure> {
    const exposure = new Exposure(this.agent, this, options.port ?? 80, options.listenPort ?? 0, options.lan ?? false, options.name);
    this.exposures.add(exposure);
    try {
      await exposure.listen();
    } catch (error) {
      this.exposures.delete(exposure);
      throw error;
    }
    return exposure;
  }

  /** Closes this link's listeners and forgets the board. */
  dispose(): void {
    for (const exposure of [...this.exposures]) exposure.close();
    this.agent.dropLink(this);
    this.board = undefined;
  }

  /** @internal */
  forget(exposure: Exposure): void {
    this.exposures.delete(exposure);
  }

  /** @internal The agent is back: listen again. */
  reconnected(): void {
    for (const exposure of this.exposures) exposure.listen().catch(() => {});
  }

  /** @internal A real connection arrived for `exposure`. */
  incoming(conn: number, exposure: Exposure): void {
    const socket = this.board?.connect(exposure.sketchPort);
    if (!socket) {
      this.agent.send({ t: 'refuse', conn });
      return;
    }
    this.agent.adoptConn(conn, {
      dialed: () => {},
      data: (bytes) => socket.send(bytes),
      closed: () => socket.close(),
    });
    socket.onClose = () => this.agent.closeConn(conn);
    socket.onData = (bytes) => this.agent.sendBinary(encodeTcp(conn, bytes));
  }

  /** @internal */
  deliver(frame: UdpFrame): void {
    this.board?.deliverUdp(frame.localPort, frame.host, frame.remotePort, frame.bytes);
  }

  /** A sketch's connection, held while the agent's connection is being opened. */
  private dial(socket: SocketLike): void {
    this.agent.whenReady(
      () => this.dialNow(socket),
      () => {
        if (this.options.fallback?.tcpConnect) this.options.fallback.tcpConnect(socket);
        else socket.refuse();
      },
    );
  }

  private dialNow(socket: SocketLike): void {
    // The sketch gave up while the agent's connection was being opened.
    if (socket.state !== 'connecting') return;
    const conn = this.agent.openConn({
      dialed: () => {
        // The sketch gave up waiting (its connect timed out): let the agent go too.
        if (socket.state !== 'connecting') return this.agent.closeConn(conn);
        socket.accept();
        socket.onClose = () => this.agent.closeConn(conn);
        socket.onData = (bytes) => this.agent.sendBinary(encodeTcp(conn, bytes));
      },
      data: (bytes) => socket.send(bytes),
      closed: () => (socket.state === 'connecting' ? socket.refuse() : socket.close()),
    });
    this.agent.send({ t: 'dial', conn, host: socket.host, port: socket.port, tls: socket.secure });
  }

  /** A datagram; one sent while the agent's connection is being opened goes once it is. */
  private sendUdp(packet: UdpPacketLike): boolean {
    const fallback = () => this.options.fallback?.udpSend?.(packet) ?? false;
    if (packet.port === 123 && this.options.ntp !== 'agent') return fallback();
    const send = () =>
      this.agent.sendBinary(encodeUdp({ link: this.id, localPort: packet.fromPort, host: packet.host, remotePort: packet.port, bytes: packet.bytes }));
    if (this.agent.status === 'ready') send();
    else if (this.agent.status === 'connecting') this.agent.whenReady(send, () => void fallback());
    else return fallback();
    return true;
  }
}

/** A real TCP port leading to the sketch. */
export class Exposure {
  /** The real port, once listening. */
  port: number | undefined;
  /** Where to open it: localhost, and the computer's LAN addresses when `lan`. */
  urls: string[] = [];
  active = false;
  /** Why it is not listening (port taken, agent away…). */
  error: string | undefined;
  /** Called when active, urls or error change. */
  onChange: (() => void) | undefined;
  private listenerId: number | undefined;
  private closed = false;

  /** @internal */
  constructor(
    private readonly agent: KahrabaAgent,
    /** @internal */ readonly link: BoardLink,
    readonly sketchPort: number,
    private wantedPort: number,
    readonly lan: boolean,
    readonly name: string | undefined,
  ) {}

  /** @internal */
  async listen(): Promise<void> {
    if (this.closed) return;
    const id = this.agent.newId();
    this.listenerId = id;
    this.agent.setListener(id, this);
    try {
      const message: ClientMessage = { t: 'listen', id, port: this.wantedPort, lan: this.lan, ...(this.name ? { name: this.name } : {}) };
      const reply = await this.agent.request(message, id);
      if (reply.t !== 'listening') return;
      this.port = this.wantedPort = reply.port;
      this.urls = reply.urls;
      this.active = true;
      this.error = undefined;
    } catch (error) {
      this.agent.setListener(id, undefined);
      this.error = (error as Error).message;
      throw error;
    } finally {
      this.onChange?.();
    }
  }

  /** @internal */
  lost(): void {
    this.active = false;
    this.urls = [];
    this.error = `${APP_NAME} disconnected`;
    this.onChange?.();
  }

  /** @internal The listener failed after it opened. */
  failed(message: string): void {
    this.lost();
    this.error = message;
    this.onChange?.();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.listenerId !== undefined) {
      this.agent.setListener(this.listenerId, undefined);
      if (this.active) this.agent.send({ t: 'unlisten', id: this.listenerId });
    }
    this.active = false;
    this.urls = [];
    this.link.forget(this);
    this.onChange?.();
  }
}

// ---- Serial

/** A COM port the agent opened, or a TCP port programs reach a part's UART by. */
export class SerialLink {
  state: 'opening' | 'open' | 'closed' = 'opening';
  /** A served link's TCP port on this computer, once open. */
  port: number | undefined;
  /** Programs connected to a served link. */
  peers = 0;
  /** Why it closed on its own (unplugged, agent gone...); unset after close(). */
  error: string | undefined;
  /** Bytes from the COM port, or from the programs connected. */
  onData: ((bytes: Uint8Array) => void) | undefined;
  /** It ended without close(): the device was unplugged, the agent quit... */
  onClose: ((error: string | undefined) => void) | undefined;
  /** state, port, peers or error changed. */
  onChange: (() => void) | undefined;
  private settle: { resolve(link: SerialLink): void; reject(error: Error): void } | undefined;

  /** @internal */
  constructor(
    private readonly agent: KahrabaAgent,
    readonly id: number,
    /** "COM5", or "tcp" for a served link. */
    readonly target: string,
  ) {}

  /** @internal */
  opening(): Promise<SerialLink> {
    return new Promise((resolve, reject) => (this.settle = { resolve, reject }));
  }

  /** @internal */
  opened(port: number | undefined): void {
    if (this.state !== 'opening') return;
    this.state = 'open';
    this.port = port;
    this.settle?.resolve(this);
    this.settle = undefined;
    this.onChange?.();
  }

  /** @internal */
  setPeers(peers: number): void {
    this.peers = peers;
    this.onChange?.();
  }

  /** @internal Closed by the agent's side. */
  ended(error: string | undefined): void {
    if (this.state === 'closed') return;
    const wasOpen = this.state === 'open';
    this.state = 'closed';
    this.error = error;
    this.peers = 0;
    this.settle?.reject(new Error(error ?? 'Closed.'));
    this.settle = undefined;
    if (wasOpen) this.onClose?.(error);
    this.onChange?.();
  }

  write(bytes: Uint8Array): void {
    if (this.state === 'open' && bytes.length) this.agent.sendBinary(encodeSerial(this.id, bytes));
  }

  /** A COM port's new speed (a served link has none). */
  setBaud(baud: number): void {
    if (this.state === 'open') this.agent.send({ t: 'serial-baud', link: this.id, baud });
  }

  /**
   * Raises (true) or drops (false) a COM port's DTR and RTS lines; one left out stays as it
   * is. Needs `supports('serial-signals')` (agent 0.4); a served link has no lines.
   */
  setSignals(signals: { dtr?: boolean; rts?: boolean }): void {
    if (this.state === 'open') this.agent.send({ t: 'serial-signals', link: this.id, ...signals });
  }

  close(): void {
    if (this.state === 'closed') return;
    this.agent.send({ t: 'serial-close', link: this.id });
    this.agent.dropSerial(this);
    this.state = 'closed';
    this.error = undefined;
    this.settle?.reject(new Error('Closed.'));
    this.settle = undefined;
    this.onChange?.();
  }
}
