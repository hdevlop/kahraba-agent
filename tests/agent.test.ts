import { afterEach, describe, expect, it } from 'bun:test';
import { createSocket } from 'node:dgram';
import { connect, createServer, type Server } from 'node:net';
import { Agent, appWindowUrl, shortcutName, type AgentOptions, type AppWindowRequest } from '../src/agent.js';
import { KahrabaAgent, toWifiNetworks, type LinkedBoard, type SocketLike } from '../src/client.js';
import { adoptLegacyConfig, ConfigStore } from '../src/config.js';
import type { ScannedNetwork } from '../src/protocol.js';

const ORIGIN = 'https://app.test';
const NETWORKS: ScannedNetwork[] = [
  { ssid: 'Home', bssid: 'AA:00:00:00:00:01', rssi: -60, channel: 6, secured: true },
  { ssid: 'Home', bssid: 'AA:00:00:00:00:02', rssi: -45, channel: 36, secured: true },
  { ssid: 'Cafe', rssi: -80, secured: false },
];

/** A page's WebSocket: Bun lets a test set the Origin a browser would. */
function pageSocket(origin: string) {
  return class extends WebSocket {
    constructor(url: string) {
      super(url, { headers: { Origin: origin } } as unknown as string[]);
    }
  };
}

/** Behaves like the board's sockets (Esp32Socket), recording what the host sent the sketch. */
class FakeSocket implements SocketLike {
  state: SocketLike['state'];
  received = '';
  onData: ((bytes: Uint8Array) => void) | undefined;
  onClose: (() => void) | undefined;
  constructor(
    readonly host: string,
    readonly port: number,
    readonly secure = false,
    open = false,
  ) {
    this.state = open ? 'open' : 'connecting';
  }
  accept() {
    if (this.state === 'connecting') this.state = 'open';
  }
  refuse() {
    if (this.state === 'connecting') this.state = 'closed';
  }
  send(data: Uint8Array | string) {
    if (this.state === 'open') this.received += typeof data === 'string' ? data : new TextDecoder().decode(data);
  }
  close() {
    this.state = 'closed';
  }
  /** The sketch's side. */
  write(text: string) {
    this.onData?.(new TextEncoder().encode(text));
  }
  shut() {
    const was = this.state;
    this.state = 'closed';
    if (was === 'open') this.onClose?.();
  }
}

class FakeBoard implements LinkedBoard {
  listening = new Set<number>();
  accepted: FakeSocket[] = [];
  udp: { toPort: number; fromHost: string; fromPort: number; text: string }[] = [];
  connect(port: number) {
    if (!this.listening.has(port)) return undefined;
    const socket = new FakeSocket('192.168.1.50', port, false, true);
    this.accepted.push(socket);
    return socket;
  }
  deliverUdp(toPort: number, fromHost: string, fromPort: number, data: Uint8Array) {
    this.udp.push({ toPort, fromHost, fromPort, text: new TextDecoder().decode(data) });
  }
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await Bun.sleep(5);
  }
}

let cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.reverse()) await step();
  cleanup = [];
});

function startAgent(options: { approved?: boolean; allowLoopback?: boolean; openApp?: AgentOptions['openApp'] } = {}) {
  const codes: string[] = [];
  const config = new ConfigStore();
  if (options.approved !== false) config.approve(ORIGIN);
  const agent = new Agent({
    port: 0,
    config,
    allowLoopback: options.allowLoopback ?? true,
    log: () => {},
    scan: async () => NETWORKS,
    onPairingCode: (_origin, code) => codes.push(code),
    ...(options.openApp ? { openApp: options.openApp } : {}),
  }).start();
  cleanup.push(() => agent.stop());
  return { agent, codes, config };
}

function page(agent: Agent, origin = ORIGIN) {
  const client = new KahrabaAgent({ url: `ws://127.0.0.1:${agent.port}`, WebSocket: pageSocket(origin) });
  cleanup.push(() => client.close());
  return client;
}

describe('pairing', () => {
  it('asks an unknown page for the code the agent showed, then remembers it', async () => {
    const { agent, codes, config } = startAgent({ approved: false });
    const first = page(agent);
    expect(await first.connect()).toBe('pairing');
    expect(codes).toHaveLength(1);
    await expect(first.pair('000000' === codes[0] ? '111111' : '000000')).rejects.toThrow('Wrong code.');
    await first.pair(codes[0]!);
    expect(first.status).toBe('ready');
    expect(config.isApproved(ORIGIN)).toBe(true);
    first.close();

    const again = page(agent);
    expect(await again.connect()).toBe('ready');
  });

  it('issues a new code after five wrong ones', async () => {
    const { agent, codes } = startAgent({ approved: false });
    const client = page(agent);
    await client.connect();
    const wrong = codes[0] === '999999' ? '999998' : '999999';
    for (let i = 0; i < 4; i++) await expect(client.pair(wrong)).rejects.toThrow('Wrong code.');
    await expect(client.pair(wrong)).rejects.toThrow('Too many wrong codes');
    expect(codes).toHaveLength(2);
    await expect(client.pair(codes[0]!)).rejects.toThrow();
    await client.pair(codes[1]!);
    expect(client.status).toBe('ready');
  });

  it('turns away connections that are not from a web page', async () => {
    const { agent } = startAgent();
    const response = await fetch(`http://127.0.0.1:${agent.port}/`, { headers: { Upgrade: 'websocket', Connection: 'Upgrade' } });
    expect(response.status).toBe(403);
    expect(await (await fetch(`http://127.0.0.1:${agent.port}/`)).text()).toStartWith('kahraba-agent');
  });

  it('rejects connect() when no agent runs', async () => {
    const { agent } = startAgent();
    const port = agent.port;
    await agent.stop();
    const client = new KahrabaAgent({ url: `ws://127.0.0.1:${port}`, WebSocket: pageSocket(ORIGIN) });
    await expect(client.connect()).rejects.toThrow('Kahraba Agent is not running');
    expect(client.status).toBe('offline');
  });
});

describe('scan', () => {
  it('returns what the computer sees, and maps it to the board networks', async () => {
    const { agent } = startAgent();
    const client = page(agent);
    await client.connect();
    const networks = await client.scan();
    expect(networks).toEqual(NETWORKS);
    expect(toWifiNetworks(networks, { Home: 'secret123' })).toEqual([
      { ssid: 'Home', rssi: -45, channel: 36, bssid: 'AA:00:00:00:00:02', password: 'secret123' },
      { ssid: 'Cafe', rssi: -80 },
    ]);
  });
});

describe('app window', () => {
  it('opens a path on the page’s own origin, with a desktop shortcut', async () => {
    const opened: AppWindowRequest[] = [];
    const { agent } = startAgent({
      openApp: async (request) => {
        opened.push(request);
        return { shortcut: true };
      },
    });
    const client = page(agent);
    await client.connect();
    expect(client.supports('app-window')).toBe(true);
    expect(await client.openAppWindow('/editor?window=app', { shortcut: 'Kahraba/Lab: Fast', icon: '/branding/icon.png' })).toEqual({
      shortcut: true,
    });
    expect(opened).toEqual([
      { url: `${ORIGIN}/editor?window=app`, origin: ORIGIN, shortcut: 'KahrabaLab Fast', icon: `${ORIGIN}/branding/icon.png` },
    ]);
    // Once a window opens, the next waits a moment.
    await expect(client.openAppWindow('/editor')).rejects.toThrow('A window is opening already.');
  });

  it('refuses a path that leaves the page’s origin', async () => {
    let calls = 0;
    const { agent } = startAgent({ openApp: async () => (calls++, { shortcut: false }) });
    const client = page(agent);
    await client.connect();
    for (const path of ['//evil.test/x', 'https://evil.test/', 'editor', '/\\evil.test']) {
      await expect(client.openAppWindow(path)).rejects.toThrow('is not a path on app.test');
    }
    expect(calls).toBe(0);
  });

  it('is not offered when the agent cannot open windows', async () => {
    const { agent } = startAgent();
    const client = page(agent);
    await client.connect();
    expect(client.supports('app-window')).toBe(false);
    await expect(client.openAppWindow('/editor')).rejects.toThrow('Update Kahraba Agent to 0.5');
  });

  it('keeps URLs on the origin and names safe as files', () => {
    expect(appWindowUrl(ORIGIN, '/a/b?c=d#e')).toBe(`${ORIGIN}/a/b?c=d#e`);
    expect(appWindowUrl(ORIGIN, '/../x')).toBe(`${ORIGIN}/x`);
    expect(appWindowUrl(ORIGIN, '/a b')).toBeUndefined();
    expect(appWindowUrl(ORIGIN, 42)).toBeUndefined();
    expect(shortcutName('  ..KahrabaLab (fast)<>|?*.. ')).toBe('KahrabaLab (fast)');
    expect(shortcutName('\\/:*')).toBeUndefined();
  });
});

describe('expose', () => {
  it('carries a real TCP connection to the sketch and back', async () => {
    const { agent } = startAgent();
    const client = page(agent);
    await client.connect();
    const board = new FakeBoard();
    board.listening.add(80);
    const link = client.link().attach(board);
    const site = await link.expose({ port: 80 });
    expect(site.active).toBe(true);
    expect(site.urls).toEqual([`http://localhost:${site.port}`]);

    const real = connect(site.port!, '127.0.0.1');
    let answer = '';
    let ended = false;
    real.on('data', (bytes) => (answer += bytes.toString()));
    real.on('close', () => (ended = true));
    real.write('GET / HTTP/1.1\r\n\r\n');
    await until(() => board.accepted[0]?.received.includes('GET /') ?? false);
    const sketchSide = board.accepted[0]!;
    sketchSide.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi');
    sketchSide.shut();
    await until(() => ended);
    expect(answer).toBe('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi');
  });

  it('answers an HTTP request with 503 when nothing in the sketch listens', async () => {
    const { agent } = startAgent();
    const client = page(agent);
    await client.connect();
    const link = client.link().attach(new FakeBoard());
    const site = await link.expose({ port: 80 });
    const response = await fetch(`http://127.0.0.1:${site.port}/`);
    expect(response.status).toBe(503);
    expect(await response.text()).toContain('not on a WiFi network');
  });

  it('reports a port already in use', async () => {
    const { agent } = startAgent();
    const client = page(agent);
    await client.connect();
    const blocker = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') });
    cleanup.push(() => blocker.stop(true));
    const link = client.link().attach(new FakeBoard());
    await expect(link.expose({ listenPort: blocker.port! })).rejects.toThrow('already in use');
  });

  it('listens again on the same port after the agent comes back', async () => {
    const config = new ConfigStore();
    config.approve(ORIGIN);
    const options = { port: 0, config, log: () => {} };
    let agent = new Agent(options).start();
    const port = agent.port;
    const client = new KahrabaAgent({ url: `ws://127.0.0.1:${port}`, WebSocket: pageSocket(ORIGIN), reconnect: 50 });
    cleanup.push(() => client.close());
    await client.connect();
    const board = new FakeBoard();
    board.listening.add(80);
    const site = await client.link().attach(board).expose();
    const realPort = site.port;
    await agent.stop();
    await until(() => !site.active);
    agent = new Agent({ ...options, port }).start();
    cleanup.push(() => agent.stop());
    await until(() => site.active, 5000);
    expect(site.port).toBe(realPort!);
    const response = fetch(`http://127.0.0.1:${realPort}/`);
    await until(() => board.accepted.length === 1);
    board.accepted[0]!.write('HTTP/1.1 204 No Content\r\n\r\n');
    board.accepted[0]!.shut();
    expect((await response).status).toBe(204);
  });
});

describe('dial', () => {
  function echoServer(): Promise<Server> {
    return new Promise((resolve) => {
      const server = createServer((socket) => socket.on('data', (bytes) => socket.write(`echo:${bytes}`)));
      server.listen(0, '127.0.0.1', () => resolve(server));
      cleanup.push(() => server.close());
    });
  }

  it('connects the sketch to a real server', async () => {
    const { agent } = startAgent();
    const client = page(agent);
    await client.connect();
    const server = await echoServer();
    const link = client.link().attach(new FakeBoard());
    const socket = new FakeSocket('127.0.0.1', (server.address() as { port: number }).port);
    link.hooks.tcpConnect(socket);
    await until(() => socket.state === 'open');
    socket.write('ping');
    await until(() => socket.received === 'echo:ping');
    socket.shut();
  });

  it('refuses a server that is not there', async () => {
    const { agent } = startAgent();
    const client = page(agent);
    await client.connect();
    const server = await echoServer();
    const port = (server.address() as { port: number }).port;
    await new Promise((resolve) => server.close(resolve));
    const socket = new FakeSocket('127.0.0.1', port);
    client.link().hooks.tcpConnect(socket);
    await until(() => socket.state === 'closed');
  });

  it('keeps sketches off this computer unless allowed', async () => {
    const { agent } = startAgent({ allowLoopback: false });
    const client = page(agent);
    await client.connect();
    const server = await echoServer();
    let connected = false;
    server.on('connection', () => (connected = true));
    const socket = new FakeSocket('localhost', (server.address() as { port: number }).port);
    client.link().hooks.tcpConnect(socket);
    await until(() => socket.state === 'closed');
    expect(connected).toBe(false);
  });

  it('holds a connection made while the agent is being reached', async () => {
    const { agent } = startAgent();
    const client = page(agent);
    const connecting = client.connect();
    expect(client.status).toBe('connecting');
    const server = await echoServer();
    const socket = new FakeSocket('127.0.0.1', (server.address() as { port: number }).port);
    client.link().attach(new FakeBoard()).hooks.tcpConnect(socket);
    expect(socket.state).toBe('connecting');
    await connecting;
    await until(() => socket.state === 'open');
  });

  it('refuses a held connection when the agent is not there', async () => {
    const client = new KahrabaAgent({ url: 'ws://127.0.0.1:1' });
    const connecting = client.connect().catch(() => 'offline');
    const socket = new FakeSocket('example.com', 80);
    client.link().hooks.tcpConnect(socket);
    expect(socket.state).toBe('connecting');
    expect(await connecting).toBe('offline');
    expect(socket.state).toBe('closed');
  });

  it('uses the fallback while the agent is away', () => {
    const client = new KahrabaAgent({ url: 'ws://127.0.0.1:1' });
    const fallback: SocketLike[] = [];
    const link = client.link({ fallback: { tcpConnect: (s) => fallback.push(s), udpSend: () => true } });
    const socket = new FakeSocket('example.com', 80);
    link.hooks.tcpConnect(socket);
    expect(fallback).toEqual([socket]);
    expect(link.hooks.udpSend({ fromPort: 1, host: 'h', port: 2, bytes: new Uint8Array() })).toBe(true);
    const bare = new FakeSocket('example.com', 80);
    client.link().hooks.tcpConnect(bare);
    expect(bare.state).toBe('closed');
  });
});

describe('udp', () => {
  it('sends the sketch datagrams out and delivers the replies', async () => {
    const { agent } = startAgent();
    const client = page(agent);
    await client.connect();
    const echo = createSocket('udp4');
    cleanup.push(() => echo.close());
    echo.on('message', (bytes, from) => echo.send(`echo:${bytes}`, from.port, from.address));
    await new Promise<void>((resolve) => echo.bind(0, '127.0.0.1', resolve));
    const board = new FakeBoard();
    const link = client.link().attach(board);
    const sent = link.hooks.udpSend({ fromPort: 4210, host: '127.0.0.1', port: echo.address().port, bytes: new TextEncoder().encode('hi') });
    expect(sent).toBe(true);
    await until(() => board.udp.length === 1);
    expect(board.udp[0]).toEqual({ toPort: 4210, fromHost: '127.0.0.1', fromPort: echo.address().port, text: 'echo:hi' });
  });

  it('leaves NTP to the board', async () => {
    const { agent } = startAgent();
    const client = page(agent);
    await client.connect();
    const link = client.link().attach(new FakeBoard());
    expect(link.hooks.udpSend({ fromPort: 2390, host: 'pool.ntp.org', port: 123, bytes: new Uint8Array(48) })).toBe(false);
  });
});

describe('the person at the computer', () => {
  it('allows a waiting page without the code', async () => {
    const { agent, config } = startAgent({ approved: false });
    const client = page(agent);
    expect(await client.connect()).toBe('pairing');
    const waiting = agent.snapshot().sessions.find((s) => s.state === 'pairing')!;
    expect(waiting.code).toMatch(/^\d{6}$/);
    agent.approve(waiting.id);
    await until(() => client.status === 'ready');
    expect(config.isApproved(ORIGIN)).toBe(true);
  });

  it('denies a page: it stops asking, and is turned away for a minute', async () => {
    const { agent } = startAgent({ approved: false });
    const client = new KahrabaAgent({ url: `ws://127.0.0.1:${agent.port}`, WebSocket: pageSocket(ORIGIN), reconnect: 30 });
    cleanup.push(() => client.close());
    await client.connect();
    agent.deny(agent.snapshot().sessions[0]!.id);
    await until(() => client.denied !== undefined);
    expect(client.denied).toBe('Denied at the computer.');
    await Bun.sleep(150);
    expect(client.status).toBe('offline');
    expect(agent.snapshot().sessions).toHaveLength(0);

    const again = page(agent);
    await expect(again.connect()).rejects.toThrow('try again in a minute');
    expect(agent.snapshot().sessions.filter((s) => s.state === 'pairing')).toHaveLength(0);
  });

  it('revokes a page: disconnected, and asked again next time', async () => {
    const { agent, config } = startAgent();
    const client = page(agent);
    expect(await client.connect()).toBe('ready');
    agent.revoke(ORIGIN);
    await until(() => client.denied !== undefined);
    expect(config.isApproved(ORIGIN)).toBe(false);
  });

  it('shows each page with its named ports', async () => {
    const { agent } = startAgent();
    const client = page(agent);
    await client.connect();
    await client.link().attach(new FakeBoard()).expose({ name: 'U1' });
    const [session] = agent.snapshot().sessions;
    expect(session?.state).toBe('ready');
    expect(session?.listeners.map((l) => l.name)).toEqual(['U1']);
    expect(agent.snapshot().activity.some((entry) => entry.text.includes('U1 on port'))).toBe(true);
  });

  it('keeps pages on this computer when network access is off', async () => {
    const { agent } = startAgent();
    agent.allowLan = false;
    const client = page(agent);
    await client.connect();
    const site = await client.link().attach(new FakeBoard()).expose({ lan: true });
    expect(site.urls).toEqual([`http://localhost:${site.port}`]);
  });
});

describe('config', () => {
  it('sees changes another process made to the file', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const path = join(mkdtempSync(join(tmpdir(), 'kahraba-agent-')), 'config.json');
    const app = new ConfigStore(path);
    const cli = new ConfigStore(path);
    app.approve('https://a.test');
    expect(cli.isApproved('https://a.test')).toBe(true);
    await Bun.sleep(20);
    cli.revoke('https://a.test');
    await Bun.sleep(20);
    app.approve('https://b.test');
    expect(new ConfigStore(path).origins()).toEqual(['https://b.test']);
    app.setSetting('allowLan', false);
    expect(new ConfigStore(path).settings().allowLan).toBe(false);
  });

  it('starts from espagent’s pages and settings once, and never over its own', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const folder = mkdtempSync(join(tmpdir(), 'kahraba-agent-'));
    const legacy = join(folder, 'espagent', 'config.json');
    const path = join(folder, 'kahraba-agent', 'config.json');
    expect(adoptLegacyConfig(path, legacy)).toBe(false);
    await import('node:fs').then(({ mkdirSync }) => mkdirSync(join(folder, 'espagent')));
    writeFileSync(legacy, JSON.stringify({ origins: ['https://lab.test'], settings: { allowLan: false } }));
    expect(adoptLegacyConfig(path, legacy)).toBe(true);
    const config = new ConfigStore(path);
    expect(config.isApproved('https://lab.test')).toBe(true);
    expect(config.settings().allowLan).toBe(false);
    config.revoke('https://lab.test');
    expect(adoptLegacyConfig(path, legacy)).toBe(false);
    expect(new ConfigStore(path).origins()).toEqual([]);
  });
});
