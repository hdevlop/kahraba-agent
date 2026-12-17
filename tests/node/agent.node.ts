/**
 * The agent under Node, as the KahrabaLab desktop app (Electron) runs it: node:http and ws in
 * place of Bun.serve. `bun run test:node` bundles this for Node and runs it with node --test.
 */
import assert from 'node:assert/strict';
import { connect, createServer, type Server } from 'node:net';
import { afterEach, describe, it } from 'node:test';
import { WebSocket as NodeWebSocket } from 'ws';
import { Agent } from '../../src/agent.js';
import { KahrabaAgent, type LinkedBoard, type SocketLike } from '../../src/client.js';
import { ConfigStore } from '../../src/config.js';
import type { ScannedNetwork } from '../../src/protocol.js';

const ORIGIN = 'https://app.test';
const NETWORKS: ScannedNetwork[] = [{ ssid: 'Home', bssid: 'AA:00:00:00:00:01', rssi: -60, channel: 6, secured: true }];

/** A page's WebSocket, with the Origin a browser would send. */
function pageSocket(origin: string) {
  return class extends NodeWebSocket {
    constructor(url: string) {
      super(url, { origin });
    }
  } as unknown as new (url: string) => WebSocket;
}

class FakeSocket implements SocketLike {
  state: SocketLike['state'];
  received = 0;
  text = '';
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
    if (this.state !== 'open') return;
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    this.received += bytes.length;
    if (this.text.length < 4096) this.text += new TextDecoder().decode(bytes);
  }
  close() {
    this.state = 'closed';
  }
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
  connect(port: number) {
    if (!this.listening.has(port)) return undefined;
    const socket = new FakeSocket('192.168.1.50', port, false, true);
    this.accepted.push(socket);
    return socket;
  }
  deliverUdp() {}
}

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

let cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.reverse()) await step();
  cleanup = [];
});

async function startAgent(options: { approved?: boolean } = {}) {
  const codes: string[] = [];
  const config = new ConfigStore();
  if (options.approved !== false) config.approve(ORIGIN);
  const agent = await new Agent({
    port: 0,
    config,
    allowLoopback: true,
    log: () => {},
    scan: async () => NETWORKS,
    onPairingCode: (_origin, code) => codes.push(code),
  }).listen();
  cleanup.push(() => agent.stop());
  return { agent, codes, config };
}

function page(agent: Agent) {
  const client = new KahrabaAgent({ url: `ws://127.0.0.1:${agent.port}`, WebSocket: pageSocket(ORIGIN) });
  cleanup.push(() => client.close());
  return client;
}

/** A raw HTTP exchange, for requests fetch() will not send (an Upgrade without Origin). */
function raw(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(request));
    let answer = '';
    socket.on('data', (bytes) => (answer += bytes.toString()));
    socket.on('close', () => resolve(answer));
    socket.on('error', reject);
  });
}

describe('the agent under Node', () => {
  it('refuses start() and serves after listen()', async () => {
    assert.throws(() => new Agent({ port: 0, log: () => {} }).start(), /listen\(\)/);
    const { agent } = await startAgent();
    assert.ok(agent.port > 0);
    assert.match(await (await fetch(`http://127.0.0.1:${agent.port}/`)).text(), /^kahraba-agent /);
  });

  it('turns away a WebSocket without an Origin', async () => {
    const { agent } = await startAgent();
    const answer = await raw(
      agent.port,
      'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
    );
    assert.match(answer, /^HTTP\/1.1 403/);
  });

  it('pairs a page with the code, then remembers it', async () => {
    const { agent, codes, config } = await startAgent({ approved: false });
    const first = page(agent);
    assert.equal(await first.connect(), 'pairing');
    await first.pair(codes[0]!);
    assert.equal(first.status, 'ready');
    assert.ok(config.isApproved(ORIGIN));
    first.close();
    assert.equal(await page(agent).connect(), 'ready');
  });

  it('scans WiFi', async () => {
    const { agent } = await startAgent();
    const client = page(agent);
    await client.connect();
    assert.deepEqual(await client.scan(), NETWORKS);
  });

  it('carries a real TCP connection to the sketch and back', async () => {
    const { agent } = await startAgent();
    const client = page(agent);
    await client.connect();
    const board = new FakeBoard();
    board.listening.add(80);
    const site = await client.link().attach(board).expose({ port: 80 });
    const real = connect(site.port!, '127.0.0.1');
    let answer = '';
    let ended = false;
    real.on('data', (bytes) => (answer += bytes.toString()));
    real.on('close', () => (ended = true));
    real.write('GET / HTTP/1.1\r\n\r\n');
    await until(() => board.accepted[0]?.text.includes('GET /') ?? false);
    board.accepted[0]!.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi');
    board.accepted[0]!.shut();
    await until(() => ended);
    assert.equal(answer, 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi');
  });

  it('connects the sketch to a real server', async () => {
    const { agent } = await startAgent();
    const client = page(agent);
    await client.connect();
    const server = await new Promise<Server>((resolve) => {
      const s = createServer((socket) => socket.on('data', (bytes) => socket.write(`echo:${bytes}`)));
      s.listen(0, '127.0.0.1', () => resolve(s));
    });
    cleanup.push(() => server.close());
    const socket = new FakeSocket('127.0.0.1', (server.address() as { port: number }).port);
    client.link().attach(new FakeBoard()).hooks.tcpConnect(socket);
    await until(() => socket.state === 'open');
    socket.write('ping');
    await until(() => socket.text === 'echo:ping');
    socket.shut();
  });

  it('carries more than the backpressure limit to the page without losing bytes', async () => {
    const { agent } = await startAgent();
    const client = page(agent);
    await client.connect();
    const board = new FakeBoard();
    board.listening.add(80);
    const site = await client.link().attach(board).expose({ port: 80 });
    const total = 12 * 1024 * 1024;
    const real = connect(site.port!, '127.0.0.1', () => {
      const chunk = Buffer.alloc(64 * 1024, 0x61);
      for (let sent = 0; sent < total; sent += chunk.length) real.write(chunk);
    });
    cleanup.push(() => real.destroy());
    await until(() => (board.accepted[0]?.received ?? 0) >= total, 20_000);
    assert.equal(board.accepted[0]!.received, total);
  });

  it('closes its pages when it stops', async () => {
    const { agent } = await startAgent();
    const client = page(agent);
    await client.connect();
    await agent.stop();
    await until(() => client.status !== 'ready');
  });
});
