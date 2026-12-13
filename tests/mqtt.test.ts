import { afterEach, describe, expect, it } from 'bun:test';
import { Agent } from '../src/agent.js';
import { KahrabaAgent, type LinkedBoard, type MqttMessage, type SocketLike } from '../src/client.js';
import { ConfigStore } from '../src/config.js';
import { MqttBroker, topicMatches, validFilter, validTopic } from '../src/mqtt.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// ---- A sketch's side of MQTT, just enough to drive the broker

function u16(n: number): number[] {
  return [n >> 8, n & 0xff];
}

function str(s: string): number[] {
  const bytes = [...encoder.encode(s)];
  return [...u16(bytes.length), ...bytes];
}

function frame(first: number, body: number[]): Uint8Array {
  const header = [first];
  let rest = body.length;
  do {
    let byte = rest % 128;
    rest = Math.floor(rest / 128);
    if (rest) byte |= 0x80;
    header.push(byte);
  } while (rest);
  return new Uint8Array([...header, ...body]);
}

interface ConnectOptions {
  keepAlive?: number;
  clean?: boolean;
  will?: { topic: string; payload: string; retain?: boolean };
  protocol?: string;
  level?: number;
}

function connectPacket(id: string, options: ConnectOptions = {}): Uint8Array {
  let flags = options.clean === false ? 0 : 0x02;
  const payload = str(id);
  if (options.will) {
    flags |= 0x04 | (options.will.retain ? 0x20 : 0);
    payload.push(...str(options.will.topic), ...str(options.will.payload));
  }
  return frame(0x10, [...str(options.protocol ?? 'MQTT'), options.level ?? 4, flags, ...u16(options.keepAlive ?? 60), ...payload]);
}

function publishPacket(topic: string, payload: string, options: { qos?: number; retain?: boolean; id?: number } = {}): Uint8Array {
  const qos = options.qos ?? 0;
  return frame(0x30 | (qos << 1) | (options.retain ? 1 : 0), [...str(topic), ...(qos ? u16(options.id ?? 1) : []), ...encoder.encode(payload)]);
}

function subscribePacket(id: number, filters: [string, number][]): Uint8Array {
  return frame(0x82, [...u16(id), ...filters.flatMap(([filter, qos]) => [...str(filter), qos])]);
}

const DISCONNECT = new Uint8Array([0xe0, 0]);

interface Packet {
  type: number;
  flags: number;
  body: Uint8Array;
}

/** The packets in a stream of bytes. */
function packets(bytes: Uint8Array): Packet[] {
  const found: Packet[] = [];
  let at = 0;
  while (at < bytes.length) {
    const first = bytes[at++]!;
    let length = 0;
    let multiplier = 1;
    let byte: number;
    do {
      byte = bytes[at++]!;
      length += (byte & 0x7f) * multiplier;
      multiplier *= 128;
    } while (byte & 0x80);
    found.push({ type: first >> 4, flags: first & 0x0f, body: bytes.subarray(at, at + length) });
    at += length;
  }
  return found;
}

/** A PUBLISH as topic, payload, QoS and retain. */
function published(packet: Packet): { topic: string; payload: string; qos: number; retain: boolean } {
  const length = (packet.body[0]! << 8) | packet.body[1]!;
  const topic = decoder.decode(packet.body.subarray(2, 2 + length));
  const qos = (packet.flags >> 1) & 3;
  const start = 2 + length + (qos ? 2 : 0);
  return { topic, payload: decoder.decode(packet.body.subarray(start)), qos, retain: (packet.flags & 1) === 1 };
}

/** A client straight on the broker, recording what it gets. */
function sketch(broker: MqttBroker) {
  let bytes = new Uint8Array(0);
  const state = { closed: false };
  const connection = broker.connect({
    send: (more) => {
      const next = new Uint8Array(bytes.length + more.length);
      next.set(bytes);
      next.set(more, bytes.length);
      bytes = next;
    },
    close: () => (state.closed = true),
  });
  return {
    connection,
    state,
    send: (...chunks: Uint8Array[]) => chunks.forEach((chunk) => connection.receive(chunk)),
    packets: () => packets(bytes),
    messages: () => packets(bytes).filter((p) => p.type === 3).map(published),
  };
}

function connected(broker: MqttBroker, id: string, options?: ConnectOptions) {
  const client = sketch(broker);
  client.send(connectPacket(id, options));
  return client;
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

function broker(): MqttBroker {
  const created = new MqttBroker();
  cleanup.push(() => created.close());
  return created;
}

describe('topics', () => {
  it('matches filters as MQTT does', () => {
    expect(topicMatches('a/b', 'a/b')).toBe(true);
    expect(topicMatches('a/+', 'a/b')).toBe(true);
    expect(topicMatches('a/+', 'a/b/c')).toBe(false);
    expect(topicMatches('a/#', 'a/b/c')).toBe(true);
    expect(topicMatches('a/#', 'a')).toBe(true);
    expect(topicMatches('+/b', '/b')).toBe(true);
    expect(topicMatches('#', '$SYS/x')).toBe(false);
    expect(topicMatches('$SYS/#', '$SYS/x')).toBe(true);
    expect(topicMatches('a/b', 'a/c')).toBe(false);
  });

  it('tells good filters and topics from bad ones', () => {
    expect(['#', 'a/#', '+', 'a/+/c', '+/+'].every(validFilter)).toBe(true);
    expect(['', 'a#', 'a/#/b', 'a+/b', 'a/b+'].some(validFilter)).toBe(false);
    expect(validTopic('a/b')).toBe(true);
    expect(['', 'a/+', 'a/#'].some(validTopic)).toBe(false);
  });
});

describe('the broker', () => {
  it('accepts a sketch and passes messages between clients', () => {
    const b = broker();
    const led = connected(b, 'led');
    expect(led.packets()[0]).toEqual({ type: 2, flags: 0, body: new Uint8Array([0, 0]) });
    led.send(subscribePacket(7, [['home/led/set', 1], ['bad/#/x', 0]]));
    expect(led.packets()[1]).toEqual({ type: 9, flags: 0, body: new Uint8Array([0, 7, 1, 0x80]) });
    const phone = connected(b, 'phone');
    phone.send(publishPacket('home/led/set', 'ON', { qos: 1, id: 3 }));
    expect(phone.packets()[1]).toEqual({ type: 4, flags: 0, body: new Uint8Array([0, 3]) });
    expect(led.messages()).toEqual([{ topic: 'home/led/set', payload: 'ON', qos: 1, retain: false }]);
    phone.send(publishPacket('home/other', 'x'));
    expect(led.messages()).toHaveLength(1);
    expect(b.clientIds().sort()).toEqual(['led', 'phone']);
  });

  it('reads packets split anywhere', () => {
    const b = broker();
    const led = connected(b, 'led');
    led.send(subscribePacket(1, [['t', 0]]));
    const phone = sketch(b);
    const bytes = new Uint8Array([...connectPacket('phone'), ...publishPacket('t', 'hello'), 0xc0, 0]);
    for (const byte of bytes) phone.send(new Uint8Array([byte]));
    expect(led.messages()).toEqual([{ topic: 't', payload: 'hello', qos: 0, retain: false }]);
    expect(phone.packets().map((p) => p.type)).toEqual([2, 13]);
  });

  it('keeps retained messages for later subscribers, and clears them with an empty one', () => {
    const b = broker();
    const led = connected(b, 'led');
    led.send(publishPacket('home/led/state', 'OFF', { retain: true }));
    const page = connected(b, 'page');
    page.send(subscribePacket(1, [['home/#', 0]]));
    expect(page.messages()).toEqual([{ topic: 'home/led/state', payload: 'OFF', qos: 0, retain: true }]);
    led.send(publishPacket('home/led/state', '', { retain: true }));
    const late = connected(b, 'late');
    late.send(subscribePacket(1, [['home/#', 0]]));
    expect(late.messages()).toEqual([]);
  });

  it('sends the will when a client drops, not when it says goodbye', () => {
    const b = broker();
    const watcher = connected(b, 'watcher');
    watcher.send(subscribePacket(1, [['status/#', 0]]));
    const lost = connected(b, 'lost', { will: { topic: 'status/lost', payload: 'gone' } });
    const polite = connected(b, 'polite', { will: { topic: 'status/polite', payload: 'gone' } });
    polite.send(DISCONNECT);
    expect(polite.state.closed).toBe(true);
    lost.connection.closed();
    expect(watcher.messages()).toEqual([{ topic: 'status/lost', payload: 'gone', qos: 0, retain: false }]);
    expect(b.clientIds()).toEqual(['watcher']);
  });

  it('lets a client id connect again in place of its old connection', () => {
    const b = broker();
    const first = connected(b, 'board');
    const second = connected(b, 'board');
    expect(first.state.closed).toBe(true);
    expect(second.state.closed).toBe(false);
    expect(b.clientIds()).toEqual(['board']);
  });

  it('refuses a protocol it does not speak, and garbage', () => {
    const b = broker();
    const old = connected(b, 'old', { level: 5 });
    expect(old.packets()[0]?.body).toEqual(new Uint8Array([0, 1]));
    expect(old.state.closed).toBe(true);
    const v31 = connected(b, 'v31', { protocol: 'MQIsdp', level: 3 });
    expect(v31.packets()[0]?.body).toEqual(new Uint8Array([0, 0]));
    const junk = sketch(b);
    junk.send(encoder.encode('GET / HTTP/1.1\r\n\r\n'));
    expect(junk.state.closed).toBe(true);
    expect(b.clientIds()).toEqual(['v31']);
  });

  it('takes QoS 2 once, and completes its handshake', () => {
    const b = broker();
    const led = connected(b, 'led');
    led.send(subscribePacket(1, [['t', 2]]));
    expect(led.packets()[1]?.body).toEqual(new Uint8Array([0, 1, 1]));
    const phone = connected(b, 'phone');
    phone.send(publishPacket('t', 'once', { qos: 2, id: 9 }), publishPacket('t', 'once', { qos: 2, id: 9 }), frame(0x62, u16(9)));
    expect(phone.packets().map((p) => p.type)).toEqual([2, 5, 5, 7]);
    expect(led.messages()).toEqual([{ topic: 't', payload: 'once', qos: 1, retain: false }]);
  });

  it('drops a client that goes quiet past its keep-alive', async () => {
    const b = broker();
    const quiet = connected(b, 'quiet', { keepAlive: 1 });
    await until(() => quiet.state.closed, 2500);
    expect(b.clientIds()).toEqual([]);
  });

  it('serves a page as a client of its own', () => {
    const b = broker();
    const seen: string[] = [];
    const page = b.page((topic, payload, retain) => seen.push(`${topic}=${decoder.decode(payload)}${retain ? ' (retained)' : ''}`));
    const led = connected(b, 'led');
    led.send(publishPacket('home/led/state', 'OFF', { retain: true }), subscribePacket(1, [['home/led/set', 1]]));
    expect(page.subscribe('home/#')).toBeUndefined();
    expect(page.subscribe('a/#/b')).toBe('"a/#/b" is not a topic filter.');
    expect(page.publish('home/led/set', 'ON', false)).toBeUndefined();
    expect(page.publish('home/+', 'ON', false)).toBe('Cannot publish to "home/+".');
    expect(led.messages()).toEqual([{ topic: 'home/led/set', payload: 'ON', qos: 1, retain: false }]);
    expect(seen).toEqual(['home/led/state=OFF (retained)', 'home/led/set=ON']);
    page.close();
    led.send(publishPacket('home/led/state', 'ON'));
    expect(seen).toHaveLength(2);
  });
});

// ---- Through the agent: a sketch dials broker.kahraba, the page joins over its WebSocket

const ORIGIN = 'https://app.test';

function pageSocket(origin: string) {
  return class extends WebSocket {
    constructor(url: string) {
      super(url, { headers: { Origin: origin } } as unknown as string[]);
    }
  };
}

/** The sketch's socket, keeping bytes as bytes. */
class ByteSocket implements SocketLike {
  state: SocketLike['state'] = 'connecting';
  received = new Uint8Array(0);
  onData: ((bytes: Uint8Array) => void) | undefined;
  onClose: (() => void) | undefined;
  constructor(
    readonly host: string,
    readonly port: number,
    readonly secure = false,
  ) {}
  accept() {
    if (this.state === 'connecting') this.state = 'open';
  }
  refuse() {
    if (this.state === 'connecting') this.state = 'closed';
  }
  send(data: Uint8Array | string) {
    const more = typeof data === 'string' ? encoder.encode(data) : data;
    const next = new Uint8Array(this.received.length + more.length);
    next.set(this.received);
    next.set(more, this.received.length);
    this.received = next;
  }
  close() {
    this.state = 'closed';
  }
  write(bytes: Uint8Array) {
    this.onData?.(bytes);
  }
  messages() {
    return packets(this.received).filter((p) => p.type === 3).map(published);
  }
}

const board: LinkedBoard = { connect: () => undefined, deliverUdp: () => {} };

function startAgent(mqtt = true) {
  const config = new ConfigStore();
  config.approve(ORIGIN);
  const agent = new Agent({ port: 0, config, log: () => {}, mqtt }).start();
  cleanup.push(() => agent.stop());
  const client = new KahrabaAgent({ url: `ws://127.0.0.1:${agent.port}`, WebSocket: pageSocket(ORIGIN) });
  cleanup.push(() => client.close());
  return { agent, client };
}

describe('the broker in the agent', () => {
  it('connects a sketch at broker.kahraba:1883 with the page', async () => {
    const { agent, client } = startAgent();
    await client.connect();
    expect(client.supports('mqtt-broker')).toBe(true);
    const got: MqttMessage[] = [];
    client.onMqttMessage = (message) => got.push(message);
    await client.mqttSubscribe('kahrabalab/esp32-led/state');

    const socket = new ByteSocket('Broker.Kahraba', 1883);
    client.link().attach(board).hooks.tcpConnect(socket);
    await until(() => socket.state === 'open');
    socket.write(connectPacket('kahrabalab-esp32-led'));
    socket.write(subscribePacket(1, [['kahrabalab/esp32-led/set', 0]]));
    await until(() => client.mqttClients.includes('kahrabalab-esp32-led'));
    expect(agent.snapshot().mqttClients).toEqual(['kahrabalab-esp32-led']);

    await client.mqttPublish('kahrabalab/esp32-led/set', 'ON');
    await until(() => socket.messages().length === 1);
    expect(socket.messages()[0]).toEqual({ topic: 'kahrabalab/esp32-led/set', payload: 'ON', qos: 0, retain: false });

    socket.write(publishPacket('kahrabalab/esp32-led/state', 'ON', { retain: true }));
    await until(() => got.length === 1);
    expect(got[0]).toEqual({ topic: 'kahrabalab/esp32-led/state', payload: 'ON', retain: false });

    socket.onClose?.();
    socket.state = 'closed';
    await until(() => client.mqttClients.length === 0);
  });

  it('turns away the broker name on another port, and pages with a bad filter', async () => {
    const { client } = startAgent();
    await client.connect();
    const socket = new ByteSocket(`broker.kahraba`, 8883, true);
    client.link().attach(board).hooks.tcpConnect(socket);
    await until(() => socket.state === 'closed');
    expect(client.mqttSubscribe('a/#/b')).rejects.toThrow('"a/#/b" is not a topic filter.');
  });

  it('subscribes the page again when the agent comes back', async () => {
    const config = new ConfigStore();
    config.approve(ORIGIN);
    const first = new Agent({ port: 0, config, log: () => {} }).start();
    const port = first.port;
    const client = new KahrabaAgent({ url: `ws://127.0.0.1:${port}`, WebSocket: pageSocket(ORIGIN), reconnect: 50 });
    cleanup.push(() => client.close());
    await client.connect();
    const got: string[] = [];
    client.onMqttMessage = (message) => got.push(message.payload);
    await client.mqttSubscribe('t');
    await first.stop();
    await until(() => client.status !== 'ready');
    const second = new Agent({ port, config, log: () => {} }).start();
    cleanup.push(() => second.stop());
    await until(() => client.status === 'ready');
    const other = new KahrabaAgent({ url: `ws://127.0.0.1:${port}`, WebSocket: pageSocket(ORIGIN) });
    cleanup.push(() => other.close());
    await other.connect();
    await until(() => [...second.sessions].length === 2);
    await Bun.sleep(50);
    await other.mqttPublish('t', 'still here');
    await until(() => got.includes('still here'));
  });

  it('subscribes once to what the page subscribes to as the agent becomes ready', async () => {
    const { agent, client } = startAgent();
    const got: string[] = [];
    client.onMqttMessage = (message) => got.push(message.payload);
    client.onStatus = (status) => {
      if (status === 'ready') void client.mqttSubscribe('t');
    };
    const other = new KahrabaAgent({ url: `ws://127.0.0.1:${agent.port}`, WebSocket: pageSocket(ORIGIN) });
    cleanup.push(() => other.close());
    await other.connect();
    await other.mqttPublish('t', 'kept', { retain: true });
    await client.connect();
    await until(() => got.length > 0);
    await Bun.sleep(50);
    expect(got).toEqual(['kept']);
  });

  it('has no broker when turned off', async () => {
    const { client } = startAgent(false);
    await client.connect();
    expect(client.supports('mqtt-broker')).toBe(false);
    await expect(client.mqttPublish('t', 'x')).rejects.toThrow("Kahraba Agent's MQTT broker is turned off.");
    const socket = new ByteSocket('broker.kahraba', 1883);
    client.link().attach(board).hooks.tcpConnect(socket);
    await until(() => socket.state === 'closed');
  });

  it('turns the broker off and on again, and has connected pages reconnect to learn it', async () => {
    const config = new ConfigStore();
    config.approve(ORIGIN);
    const agent = new Agent({ port: 0, config, log: () => {} }).start();
    cleanup.push(() => agent.stop());
    const client = new KahrabaAgent({ url: `ws://127.0.0.1:${agent.port}`, WebSocket: pageSocket(ORIGIN), reconnect: 50 });
    cleanup.push(() => client.close());
    await client.connect();
    await client.mqttSubscribe('t');
    const socket = new ByteSocket('broker.kahraba', 1883);
    client.link().attach(board).hooks.tcpConnect(socket);
    await until(() => socket.state === 'open');
    socket.write(connectPacket('board'));
    await until(() => agent.snapshot().mqttClients.length === 1);

    agent.setMqtt(false);
    expect(agent.snapshot().mqttClients).toEqual([]);
    await until(() => client.status === 'ready' && !client.supports('mqtt-broker'));
    await expect(client.mqttPublish('t', 'x')).rejects.toThrow("Kahraba Agent's MQTT broker is turned off.");

    agent.setMqtt(true);
    await until(() => client.status === 'ready' && client.supports('mqtt-broker'));
    const got: string[] = [];
    client.onMqttMessage = (message) => got.push(message.payload);
    await Bun.sleep(50);
    await client.mqttPublish('t', 'back');
    await until(() => got.includes('back'));
  });
});
