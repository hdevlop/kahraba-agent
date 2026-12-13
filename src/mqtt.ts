/**
 * A small MQTT 3.1.1 broker inside the agent, so sketches can use MQTT with nothing else
 * installed. A sketch reaches it by dialing BROKER_HOST:BROKER_PORT, and the agent hands that
 * connection to the broker without opening a socket. Pages join as clients of their own
 * (MqttPageClient).
 *
 * It does what ESP32 libraries (PubSubClient, AsyncMqttClient) need: QoS 0 and 1, retained
 * messages, + and # filters, keep-alive and last will. QoS 2 is accepted from clients and
 * delivered as QoS 1. No sessions are kept: a client that asks to keep one gets a new one
 * (session present 0) and subscribes again, as PubSubClient does on every connect.
 */

import { BROKER_HOST, BROKER_PORT } from './protocol.js';

export { BROKER_HOST, BROKER_PORT };

const MAX_PACKET = 256 * 1024;
const MAX_CLIENTS = 50;
const MAX_SUBSCRIPTIONS = 100;
const MAX_RETAINED = 1000;
const MAX_RETAINED_BYTES = 8 * 1024 * 1024;
const MAX_TOPIC = 1024;
const MAX_CLIENT_ID = 256;
/** QoS 2 messages a client may leave without a PUBREL. */
const MAX_UNRELEASED = 100;
/** A connection that sends no CONNECT in this long is dropped. */
const CONNECT_WAIT_MS = 10_000;

const CONNECT = 1;
const PUBLISH = 3;
const PUBACK = 4;
const PUBREC = 5;
const PUBREL = 6;
const PUBCOMP = 7;
const SUBSCRIBE = 8;
const UNSUBSCRIBE = 10;
const PINGREQ = 12;
const DISCONNECT = 14;

const encoder = new TextEncoder();
const strictDecoder = new TextDecoder('utf-8', { fatal: true });

export type Qos = 0 | 1;

/** A topic a client may publish to: not empty, no wildcards. */
export function validTopic(topic: string): boolean {
  return topic.length > 0 && topic.length <= MAX_TOPIC && !/[+#\u0000]/.test(topic);
}

/** A subscription filter: + takes a whole level, # only the whole last one. */
export function validFilter(filter: string): boolean {
  if (!filter || filter.length > MAX_TOPIC || filter.includes('\u0000')) return false;
  const levels = filter.split('/');
  return levels.every((level, i) => {
    if (level.includes('#')) return level === '#' && i === levels.length - 1;
    return !level.includes('+') || level === '+';
  });
}

/** Whether `filter` takes `topic`; topics starting with $ only by a filter naming them. */
export function topicMatches(filter: string, topic: string): boolean {
  if (topic.startsWith('$') && (filter.startsWith('+') || filter.startsWith('#'))) return false;
  const want = filter.split('/');
  const have = topic.split('/');
  for (let i = 0; i < want.length; i++) {
    if (want[i] === '#') return true;
    if (i >= have.length) return false;
    if (want[i] !== '+' && want[i] !== have[i]) return false;
  }
  return want.length === have.length;
}

class MqttError extends Error {}

/** Reads one packet's body. */
class Reader {
  private offset = 0;

  constructor(private readonly bytes: Uint8Array) {}

  get left(): number {
    return this.bytes.length - this.offset;
  }

  u8(): number {
    if (this.left < 1) throw new MqttError('packet too short');
    return this.bytes[this.offset++]!;
  }

  u16(): number {
    if (this.left < 2) throw new MqttError('packet too short');
    const value = (this.bytes[this.offset]! << 8) | this.bytes[this.offset + 1]!;
    this.offset += 2;
    return value;
  }

  binary(): Uint8Array {
    const length = this.u16();
    if (this.left < length) throw new MqttError('packet too short');
    const value = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }

  string(): string {
    try {
      return strictDecoder.decode(this.binary());
    } catch (error) {
      if (error instanceof MqttError) throw error;
      throw new MqttError('a string is not UTF-8');
    }
  }

  rest(): Uint8Array {
    const value = this.bytes.subarray(this.offset);
    this.offset = this.bytes.length;
    return value;
  }
}

function u16(value: number): Uint8Array {
  return new Uint8Array([value >> 8, value & 0xff]);
}

function str(value: string): Uint8Array {
  const bytes = encoder.encode(value);
  const out = new Uint8Array(2 + bytes.length);
  out.set(u16(bytes.length));
  out.set(bytes, 2);
  return out;
}

/** A packet: its first byte, the remaining length, then the parts. */
function packet(first: number, ...parts: Uint8Array[]): Uint8Array {
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  const header = [first];
  let rest = length;
  do {
    let byte = rest % 128;
    rest = Math.floor(rest / 128);
    if (rest > 0) byte |= 0x80;
    header.push(byte);
  } while (rest > 0);
  const out = new Uint8Array(header.length + length);
  out.set(header);
  let at = header.length;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** The first whole packet in `buffer`, or undefined until it has arrived. */
function nextPacket(buffer: Uint8Array): { first: number; body: Uint8Array; size: number } | undefined {
  let length = 0;
  let multiplier = 1;
  let at = 1;
  for (;;) {
    if (at >= buffer.length) return undefined;
    if (at > 4) throw new MqttError('bad packet length');
    const byte = buffer[at++]!;
    length += (byte & 0x7f) * multiplier;
    if (!(byte & 0x80)) break;
    multiplier *= 128;
  }
  if (length > MAX_PACKET) throw new MqttError('packet too big');
  if (buffer.length < at + length) return undefined;
  return { first: buffer[0]!, body: buffer.subarray(at, at + length), size: at + length };
}

/** A copy: the bytes `b` views may be reused once its handler returns. */
function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

/** Something that gets messages: a client over MQTT, or a page. */
interface Subscriber {
  readonly filters: Map<string, Qos>;
  deliver(topic: string, payload: Uint8Array, qos: Qos, retain: boolean): void;
}

/** Where a connection's bytes go: the sketch's connection, through the agent. */
export interface MqttLink {
  send(bytes: Uint8Array): void;
  /** The broker ends the connection. */
  close(): void;
}

interface Will {
  readonly topic: string;
  readonly payload: Uint8Array;
  readonly qos: Qos;
  readonly retain: boolean;
}

/** One client connected over MQTT. */
export class MqttConnection implements Subscriber {
  /** Its client id, once connected. */
  id = '';
  readonly filters = new Map<string, Qos>();
  private buffer: Uint8Array = new Uint8Array(0);
  private connected = false;
  private ended = false;
  private will: Will | undefined;
  private nextId = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly unreleased = new Set<number>();

  constructor(
    private readonly broker: MqttBroker,
    private readonly link: MqttLink,
  ) {
    this.timer = setTimeout(() => this.fail('it sent no CONNECT'), CONNECT_WAIT_MS);
  }

  /** Bytes from the client. */
  receive(bytes: Uint8Array): void {
    if (this.ended) return;
    this.buffer = concat(this.buffer, bytes);
    try {
      while (!this.ended) {
        // Something other than MQTT (a browser, a typo'd port): no need to wait for more of it.
        if (!this.connected && this.buffer.length && this.buffer[0] !== CONNECT << 4) {
          throw new MqttError('the first packet was not CONNECT');
        }
        const next = nextPacket(this.buffer);
        if (!next) break;
        this.buffer = this.buffer.subarray(next.size);
        this.timer?.refresh();
        this.handle(next.first, next.body);
      }
    } catch (error) {
      this.fail(error instanceof MqttError ? error.message : String(error));
    }
  }

  /** The connection went away without a DISCONNECT: its will goes out. */
  closed(): void {
    this.finish();
  }

  /** The broker ends it: another client took its id, or the agent stops. */
  kick(): void {
    this.finish();
    this.link.close();
  }

  deliver(topic: string, payload: Uint8Array, qos: Qos, retain: boolean): void {
    if (!this.connected || this.ended) return;
    const parts = [str(topic)];
    if (qos) {
      this.nextId = (this.nextId % 0xffff) + 1;
      parts.push(u16(this.nextId));
    }
    parts.push(payload);
    this.link.send(packet((PUBLISH << 4) | (qos << 1) | (retain ? 1 : 0), ...parts));
  }

  private handle(first: number, body: Uint8Array): void {
    const type = first >> 4;
    const flags = first & 0x0f;
    const reader = new Reader(body);
    if (!this.connected) {
      if (type !== CONNECT) throw new MqttError('the first packet was not CONNECT');
      return this.connect(reader, flags);
    }
    switch (type) {
      case PUBLISH:
        return this.publish(reader, flags);
      case PUBREL: {
        const id = reader.u16();
        this.unreleased.delete(id);
        this.link.send(packet(PUBCOMP << 4, u16(id)));
        return;
      }
      // Acknowledgements of what the broker sent: over one stream it has nothing to resend.
      case PUBACK:
      case PUBREC:
      case PUBCOMP:
        return;
      case SUBSCRIBE:
        if (flags !== 2) throw new MqttError('bad SUBSCRIBE flags');
        return this.subscribe(reader);
      case UNSUBSCRIBE:
        if (flags !== 2) throw new MqttError('bad UNSUBSCRIBE flags');
        return this.unsubscribe(reader);
      case PINGREQ:
        this.link.send(new Uint8Array([0xd0, 0]));
        return;
      case DISCONNECT:
        this.will = undefined;
        this.finish();
        this.link.close();
        return;
      default:
        throw new MqttError(type === CONNECT ? 'a second CONNECT' : `unexpected packet type ${type}`);
    }
  }

  private connect(reader: Reader, flags: number): void {
    if (flags !== 0) throw new MqttError('bad CONNECT flags');
    const protocol = reader.string();
    const level = reader.u8();
    if (!((protocol === 'MQTT' && level === 4) || (protocol === 'MQIsdp' && level === 3))) {
      return this.refuse(1, `it speaks ${protocol} level ${level}`);
    }
    const options = reader.u8();
    if (options & 1) throw new MqttError('reserved CONNECT flag set');
    const keepAlive = reader.u16();
    let id = reader.string();
    let will: Will | undefined;
    if (options & 0x04) {
      const topic = reader.string();
      const payload = reader.binary().slice();
      const qos = (options >> 3) & 3;
      if (qos > 2 || !validTopic(topic)) throw new MqttError('bad will');
      will = { topic, payload, qos: qos ? 1 : 0, retain: (options & 0x20) !== 0 };
    }
    // Anyone who can reach the broker may use it: names and passwords are read and not checked.
    if (options & 0x80) reader.string();
    if (options & 0x40) reader.binary();
    if (!id) {
      if (!(options & 0x02)) return this.refuse(2, 'it has no client id');
      id = `kahraba-${crypto.randomUUID().slice(0, 8)}`;
    }
    if (id.length > MAX_CLIENT_ID) return this.refuse(2, 'its client id is too long');
    if (!this.broker.room(id)) return this.refuse(3, 'the broker is full');
    this.id = id;
    this.will = will;
    this.connected = true;
    clearTimeout(this.timer);
    this.timer = keepAlive ? setTimeout(() => this.fail('it went quiet'), keepAlive * 1500) : undefined;
    this.link.send(packet(0x20, new Uint8Array([0, 0])));
    this.broker.join(this);
  }

  private refuse(code: number, reason: string): void {
    this.link.send(packet(0x20, new Uint8Array([0, code])));
    this.fail(reason);
  }

  private publish(reader: Reader, flags: number): void {
    const qos = (flags >> 1) & 3;
    if (qos === 3) throw new MqttError('bad QoS');
    const topic = reader.string();
    if (!validTopic(topic)) throw new MqttError(`cannot publish to "${topic}"`);
    const id = qos ? reader.u16() : 0;
    const payload = reader.rest().slice();
    if (qos === 1) this.link.send(packet(PUBACK << 4, u16(id)));
    if (qos === 2) {
      this.link.send(packet(PUBREC << 4, u16(id)));
      // Sent again before its PUBREL: delivered once already.
      if (this.unreleased.has(id)) return;
      if (this.unreleased.size >= MAX_UNRELEASED) throw new MqttError('too many QoS 2 messages unreleased');
      this.unreleased.add(id);
    }
    this.broker.publish(topic, payload, qos ? 1 : 0, (flags & 1) !== 0);
  }

  private subscribe(reader: Reader): void {
    const id = reader.u16();
    if (!reader.left) throw new MqttError('SUBSCRIBE without filters');
    const codes: number[] = [];
    const added: string[] = [];
    while (reader.left) {
      const filter = reader.string();
      const qos = reader.u8();
      if (qos > 2) throw new MqttError('bad QoS');
      if (!validFilter(filter) || (!this.filters.has(filter) && this.filters.size >= MAX_SUBSCRIPTIONS)) {
        codes.push(0x80);
        continue;
      }
      const granted: Qos = qos ? 1 : 0;
      this.filters.set(filter, granted);
      codes.push(granted);
      added.push(filter);
    }
    this.link.send(packet(0x90, u16(id), new Uint8Array(codes)));
    for (const filter of added) this.broker.sendRetained(this, filter);
  }

  private unsubscribe(reader: Reader): void {
    const id = reader.u16();
    if (!reader.left) throw new MqttError('UNSUBSCRIBE without filters');
    while (reader.left) this.filters.delete(reader.string());
    this.link.send(packet(0xb0, u16(id)));
  }

  private fail(reason: string): void {
    if (this.ended) return;
    this.broker.log(`MQTT: ${this.id || 'a client'} was disconnected: ${reason}.`);
    this.finish();
    this.link.close();
  }

  private finish(): void {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.timer);
    if (!this.connected) return;
    this.broker.leave(this);
    const will = this.will;
    this.will = undefined;
    if (will) this.broker.publish(will.topic, will.payload, will.qos, will.retain);
  }
}

/** A page's place on the broker: it subscribes and publishes over the agent's WebSocket. */
export class MqttPageClient implements Subscriber {
  readonly filters = new Map<string, Qos>();
  private closed = false;

  constructor(
    private readonly broker: MqttBroker,
    private readonly onMessage: (topic: string, payload: Uint8Array, retain: boolean) => void,
  ) {}

  /** undefined, or why not. */
  subscribe(filter: unknown): string | undefined {
    if (typeof filter !== 'string' || !validFilter(filter)) return `"${String(filter)}" is not a topic filter.`;
    if (!this.filters.has(filter) && this.filters.size >= MAX_SUBSCRIPTIONS) return 'Too many subscriptions.';
    this.filters.set(filter, 1);
    this.broker.sendRetained(this, filter);
    return undefined;
  }

  unsubscribe(filter: unknown): void {
    if (typeof filter === 'string') this.filters.delete(filter);
  }

  /** undefined, or why not. */
  publish(topic: unknown, payload: unknown, retain: unknown): string | undefined {
    if (typeof topic !== 'string' || !validTopic(topic)) return `Cannot publish to "${String(topic)}".`;
    if (typeof payload !== 'string') return 'The message is not text.';
    const bytes = encoder.encode(payload);
    if (bytes.length > MAX_PACKET) return 'The message is too big.';
    this.broker.publish(topic, bytes, 1, retain === true);
    return undefined;
  }

  deliver(topic: string, payload: Uint8Array, _qos: Qos, retain: boolean): void {
    if (!this.closed) this.onMessage(topic, payload, retain);
  }

  close(): void {
    this.closed = true;
    this.broker.dropPage(this);
  }
}

export interface MqttBrokerOptions {
  readonly log?: (line: string) => void;
}

/** The broker: who is connected, what they subscribed to, and the retained messages. */
export class MqttBroker {
  /** Someone joined or left. */
  onChange: (() => void) | undefined;
  private readonly clients = new Map<string, MqttConnection>();
  private readonly pages = new Set<MqttPageClient>();
  private readonly retained = new Map<string, { payload: Uint8Array; qos: Qos }>();
  private retainedBytes = 0;

  constructor(private readonly options: MqttBrokerOptions = {}) {}

  /** A new connection to the broker; feed it the client's bytes. */
  connect(link: MqttLink): MqttConnection {
    return new MqttConnection(this, link);
  }

  /** A page joins; `onMessage` gets what its subscriptions take. */
  page(onMessage: (topic: string, payload: Uint8Array, retain: boolean) => void): MqttPageClient {
    const page = new MqttPageClient(this, onMessage);
    this.pages.add(page);
    return page;
  }

  /** The ids of the clients connected over MQTT. */
  clientIds(): string[] {
    return [...this.clients.keys()];
  }

  publish(topic: string, payload: Uint8Array, qos: Qos, retain: boolean): void {
    if (retain) this.retain(topic, payload, qos);
    for (const subscriber of [...this.clients.values(), ...this.pages]) {
      let best = -1;
      for (const [filter, granted] of subscriber.filters) if (topicMatches(filter, topic)) best = Math.max(best, granted);
      if (best >= 0) subscriber.deliver(topic, payload, Math.min(best, qos) as Qos, false);
    }
  }

  /** Ends every connection (the agent stops). */
  close(): void {
    for (const client of [...this.clients.values()]) client.kick();
    for (const page of [...this.pages]) page.close();
  }

  /** @internal */
  log(line: string): void {
    this.options.log?.(line);
  }

  /** @internal Whether `id` may connect: it is taking an old connection's place, or there is room. */
  room(id: string): boolean {
    return this.clients.has(id) || this.clients.size < MAX_CLIENTS;
  }

  /** @internal */
  join(client: MqttConnection): void {
    const old = this.clients.get(client.id);
    this.clients.set(client.id, client);
    this.log(`MQTT: ${client.id} connected.`);
    if (old) {
      this.log(`MQTT: ${client.id} connected again; the old connection was closed.`);
      old.kick();
    }
    this.onChange?.();
  }

  /** @internal */
  leave(client: MqttConnection): void {
    if (this.clients.get(client.id) !== client) return;
    this.clients.delete(client.id);
    this.log(`MQTT: ${client.id} left.`);
    this.onChange?.();
  }

  /** @internal */
  dropPage(page: MqttPageClient): void {
    this.pages.delete(page);
  }

  /** @internal The retained messages `filter` takes, to a new subscription. */
  sendRetained(subscriber: Subscriber, filter: string): void {
    const granted = subscriber.filters.get(filter) ?? 0;
    for (const [topic, message] of this.retained) {
      if (topicMatches(filter, topic)) subscriber.deliver(topic, message.payload, Math.min(granted, message.qos) as Qos, true);
    }
  }

  private retain(topic: string, payload: Uint8Array, qos: Qos): void {
    const old = this.retained.get(topic);
    if (old) {
      this.retained.delete(topic);
      this.retainedBytes -= old.payload.length;
    }
    // An empty message clears the topic's retained one.
    if (!payload.length) return;
    if (this.retained.size >= MAX_RETAINED || this.retainedBytes + payload.length > MAX_RETAINED_BYTES) {
      this.log(`MQTT: not retained on ${topic}: the broker keeps at most ${MAX_RETAINED} messages, 8 MB in all.`);
      return;
    }
    this.retained.set(topic, { payload, qos });
    this.retainedBytes += payload.length;
  }
}
