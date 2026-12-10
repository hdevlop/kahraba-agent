import { afterEach, describe, expect, it } from 'bun:test';
import { connect, createServer, type Socket } from 'node:net';
import { Agent } from '../src/agent.js';
import { KahrabaAgent } from '../src/client.js';
import { ConfigStore } from '../src/config.js';
import { decodeFrame, encodeSerial, type SerialPortInfo } from '../src/protocol.js';
import type { SerialBackend, SerialHandle } from '../src/serial/index.js';
import { describePorts, parsePnpNames, parseSerialComm } from '../src/serial/windows.js';

const ORIGIN = 'https://app.test';
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const bytes = (value: string) => new TextEncoder().encode(value);

function pageSocket(origin: string) {
  return class extends WebSocket {
    constructor(url: string) {
      super(url, { headers: { Origin: origin } } as unknown as string[]);
    }
  };
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await Bun.sleep(5);
  }
}

/** A COM port that records what it was sent, and sends what the test says. */
class FakePort implements SerialHandle {
  onData: ((bytes: Uint8Array) => void) | undefined;
  onClose: ((error: string) => void) | undefined;
  written = '';
  bauds: number[] = [];
  signals: { dtr?: boolean; rts?: boolean }[] = [];
  closed = false;
  constructor(
    readonly path: string,
    baud: number,
  ) {
    this.bauds.push(baud);
  }
  write(data: Uint8Array) {
    this.written += text(data);
  }
  setBaud(baud: number) {
    this.bauds.push(baud);
  }
  setSignals(signals: { dtr?: boolean; rts?: boolean }) {
    this.signals.push(signals);
  }
  close() {
    this.closed = true;
  }
  /** The device's side. */
  send(value: string) {
    this.onData?.(bytes(value));
  }
  unplug() {
    this.closed = true;
    this.onClose?.(`${this.path} stopped answering: was it unplugged?`);
  }
}

const PORTS: SerialPortInfo[] = [
  { path: 'COM3', kind: 'usb', label: 'USB-SERIAL CH340 (COM3)' },
  { path: 'COM7', kind: 'bluetooth', label: 'Standard Serial over Bluetooth link (COM7)' },
];

class FakeSerial implements SerialBackend {
  open_: FakePort[] = [];
  async list() {
    return PORTS;
  }
  async open(path: string, baud: number) {
    if (this.open_.some((p) => p.path === path && !p.closed)) throw new Error(`${path} is in use by another program (or another tab): close it there first.`);
    if (!PORTS.some((p) => p.path === path)) throw new Error(`${path} is not on this computer (unplugged?).`);
    const port = new FakePort(path, baud);
    this.open_.push(port);
    return port;
  }
}

let cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.reverse()) await step();
  cleanup = [];
});

function start(options: { serial?: SerialBackend | null; allowSerial?: boolean } = {}) {
  const config = new ConfigStore();
  config.approve(ORIGIN);
  const serial = new FakeSerial();
  const agent = new Agent({
    port: 0,
    config,
    log: () => {},
    serial: options.serial === undefined ? serial : options.serial,
    ...(options.allowSerial !== undefined ? { allowSerial: options.allowSerial } : {}),
  }).start();
  cleanup.push(() => agent.stop());
  return { agent, serial };
}

async function page(agent: Agent) {
  const client = new KahrabaAgent({ url: `ws://127.0.0.1:${agent.port}`, WebSocket: pageSocket(ORIGIN) });
  cleanup.push(() => client.close());
  expect(await client.connect()).toBe('ready');
  return client;
}

function tcpClient(port: number): Promise<{ socket: Socket; received: () => string }> {
  return new Promise((resolve, reject) => {
    let received = '';
    const socket = connect({ host: '127.0.0.1', port }, () => resolve({ socket, received: () => received }));
    socket.on('data', (chunk: Buffer) => (received += chunk.toString()));
    socket.on('error', reject);
    cleanup.push(() => socket.destroy());
  });
}

describe('frames', () => {
  it('round-trips serial bytes with their link', () => {
    const frame = decodeFrame(encodeSerial(513, bytes('hi')));
    expect(frame?.kind).toBe('serial');
    if (frame?.kind !== 'serial') return;
    expect(frame.link).toBe(513);
    expect(text(frame.bytes)).toBe('hi');
  });
});

describe('COM ports', () => {
  it('tells the page it can open them, and lists them', async () => {
    const { agent } = start();
    const client = await page(agent);
    expect(client.supports('serial')).toBe(true);
    expect(client.supports('serial-tcp')).toBe(true);
    expect(await client.serialPorts()).toEqual(PORTS);
  });

  it('carries bytes both ways and changes the speed', async () => {
    const { agent, serial } = start();
    const client = await page(agent);
    const link = await client.openSerial('COM3', 9600, { name: 'USB1' });
    expect(link.state).toBe('open');
    let got = '';
    link.onData = (data) => (got += text(data));

    link.write(bytes('hello'));
    const port = serial.open_[0]!;
    await until(() => port.written === 'hello');
    port.send('world');
    await until(() => got === 'world');

    link.setBaud(115200);
    await until(() => port.bauds.length === 2);
    expect(port.bauds).toEqual([9600, 115200]);
    expect(agent.snapshot().sessions[0]?.serial).toEqual([{ link: link.id, name: 'USB1', target: 'COM3' }]);

    link.close();
    await until(() => port.closed);
    expect(agent.snapshot().sessions[0]?.serial).toEqual([]);
  });

  it('drops and raises DTR and RTS, as resetting a board into its bootloader does', async () => {
    const { agent, serial } = start();
    const client = await page(agent);
    expect(client.supports('serial-signals')).toBe(true);
    const link = await client.openSerial('COM3', 115200);
    link.setSignals({ dtr: false, rts: false });
    link.setSignals({ dtr: true });
    const port = serial.open_[0]!;
    await until(() => port.signals.length === 2);
    expect(port.signals).toEqual([{ dtr: false, rts: false }, { dtr: true }]);

    // A served link has no lines.
    const served = await client.serveSerial({ port: 0 });
    served.setSignals({ dtr: false });
    link.setSignals({ rts: true });
    await until(() => port.signals.length === 3);
    expect(port.signals[2]).toEqual({ rts: true });
  });

  it('says why a port cannot open', async () => {
    const { agent } = start();
    const client = await page(agent);
    await client.openSerial('COM3', 9600);
    await expect(client.openSerial('COM3', 9600)).rejects.toThrow('COM3 is in use');
    await expect(client.openSerial('COM9', 9600)).rejects.toThrow('not on this computer');
    await expect(client.openSerial('\\\\.\\PhysicalDrive0', 9600)).rejects.toThrow('is not a COM port');
    await expect(client.openSerial('COM3', 0)).rejects.toThrow('is not a baud rate');
  });

  it('tells the page when the device goes away', async () => {
    const { agent, serial } = start();
    const client = await page(agent);
    const link = await client.openSerial('COM7', 9600);
    let ended: string | undefined;
    link.onClose = (error) => (ended = error);
    serial.open_[0]!.unplug();
    await until(() => link.state === 'closed');
    expect(ended).toContain('unplugged');
  });

  it('closes the ports a page opened when it leaves', async () => {
    const { agent, serial } = start();
    const client = await page(agent);
    await client.openSerial('COM3', 9600);
    client.close();
    await until(() => serial.open_[0]!.closed);
  });

  it('keeps pages off them when turned off, or where it cannot open them', async () => {
    const off = start({ allowSerial: false });
    const client = await page(off.agent);
    expect(client.supports('serial')).toBe(false);
    expect(await client.serialPorts()).toEqual([]);
    await expect(client.openSerial('COM3', 9600)).rejects.toThrow('turned off');

    const none = start({ serial: null });
    const other = await page(none.agent);
    expect(other.supports('serial')).toBe(false);
    expect(other.supports('serial-tcp')).toBe(true);
  });
});

describe('serial over TCP', () => {
  it('lets programs on this computer talk to the part', async () => {
    const { agent } = start();
    const client = await page(agent);
    const link = await client.serveSerial({ name: 'USB1' });
    expect(link.port).toBeGreaterThan(0);
    let got = '';
    link.onData = (data) => (got += text(data));

    const program = await tcpClient(link.port!);
    await until(() => link.peers === 1);
    program.socket.write('from python');
    await until(() => got === 'from python');
    link.write(bytes('from the board'));
    await until(() => program.received() === 'from the board');

    // Every program connected hears the board.
    const second = await tcpClient(link.port!);
    await until(() => link.peers === 2);
    link.write(bytes('!'));
    await until(() => second.received() === '!' && program.received() === 'from the board!');
    expect(agent.snapshot().sessions[0]?.serial).toEqual([{ link: link.id, name: 'USB1', target: `localhost:${link.port}`, peers: 2 }]);

    second.socket.destroy();
    await until(() => link.peers === 1);
    link.close();
    await until(() => program.socket.destroyed || program.socket.readyState === 'closed');
  });

  it('takes the port asked for, or a free one when it is taken', async () => {
    const { agent } = start();
    const client = await page(agent);
    const blocker = createServer().listen(0, '127.0.0.1');
    await new Promise((resolve) => blocker.once('listening', resolve));
    cleanup.push(() => blocker.close());
    const taken = (blocker.address() as { port: number }).port;

    const link = await client.serveSerial({ port: taken });
    expect(link.port).toBeGreaterThan(0);
    expect(link.port).not.toBe(taken);
    link.close();

    const free = link.port!;
    // Give the agent a moment to let go of it.
    await Bun.sleep(50);
    const again = await client.serveSerial({ port: free });
    expect(again.port).toBe(free);
  });

  it('ends served links when the agent goes away', async () => {
    const { agent } = start();
    const client = await page(agent);
    const link = await client.serveSerial();
    let ended: string | undefined = 'not yet';
    link.onClose = (error) => (ended = error);
    await agent.stop();
    await until(() => link.state === 'closed');
    expect(ended).toBe('Kahraba Agent disconnected');
  });
});

describe('Windows port list', () => {
  const REGISTRY = `
HKEY_LOCAL_MACHINE\\HARDWARE\\DEVICEMAP\\SERIALCOMM
    \\Device\\USBSER000    REG_SZ    COM5
    \\Device\\BthModem0    REG_SZ    COM7
    \\Device\\com0com10    REG_SZ    COM10
    \\Device\\com0com20    REG_SZ    COM11
    \\Device\\Serial0    REG_SZ    COM1
    \\Device\\Silabser0    REG_SZ    COM4
`;
  const PNP = `Arduino Uno (COM5)
Standard Serial over Bluetooth link (COM7)
com0com - serial port emulator CNCA0 (COM10)
com0com - serial port emulator CNCB0 (COM11)
Communications Port (COM1)
Silicon Labs CP210x USB to UART Bridge (COM4)
`;

  it('names each port, tells kinds apart and pairs virtual ends', () => {
    expect(describePorts(parseSerialComm(REGISTRY), parsePnpNames(PNP))).toEqual([
      { path: 'COM1', kind: 'builtin', label: 'Communications Port (COM1)' },
      { path: 'COM4', kind: 'usb', label: 'Silicon Labs CP210x USB to UART Bridge (COM4)' },
      { path: 'COM5', kind: 'usb', label: 'Arduino Uno (COM5)' },
      { path: 'COM7', kind: 'bluetooth', label: 'Standard Serial over Bluetooth link (COM7)' },
      { path: 'COM10', kind: 'virtual', label: 'com0com - serial port emulator CNCA0 (COM10)', partner: 'COM11' },
      { path: 'COM11', kind: 'virtual', label: 'com0com - serial port emulator CNCB0 (COM11)', partner: 'COM10' },
    ]);
  });

  it('still lists ports without their names', () => {
    expect(describePorts(parseSerialComm(REGISTRY), new Map())[0]).toEqual({ path: 'COM1', kind: 'builtin', label: 'COM1' });
    expect(parseSerialComm('ERROR: The system was unable to find the specified registry key or value.')).toEqual([]);
  });
});
