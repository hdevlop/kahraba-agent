/**
 * A real sketch on a real simulated board, through the agent: a phone-like client opens the
 * sketch's web page on a real port, and the sketch fetches from a real server. Compiles the
 * sketch with Docker the first time (cached in .build/); skipped without a Linux Docker engine.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Esp32Board } from '@hdevlop/esp32-wasm';
import { buildSketchAsync } from '@hdevlop/esp32-wasm/build';
import { Agent } from '../src/agent.js';
import { KahrabaAgent, toWifiNetworks } from '../src/client.js';
import { ConfigStore } from '../src/config.js';

const ORIGIN = 'https://app.test';
const UPSTREAM_PORT = 47998;

const SKETCH = `
#include <WiFi.h>
#include <WebServer.h>
#include <HTTPClient.h>

WebServer server(80);

void setup() {
  Serial.begin(115200);
  pinMode(2, OUTPUT);
  WiFi.begin("Home", "secret123");
  while (WiFi.status() != WL_CONNECTED) delay(100);
  server.on("/", []() { server.send(200, "text/html", "<h1>ESP32</h1>"); });
  server.on("/led", []() {
    if (server.hasArg("state")) digitalWrite(2, server.arg("state") == "on" ? HIGH : LOW);
    server.send(200, "application/json", String("{\\"led\\":") + digitalRead(2) + "}");
  });
  server.on("/relay", []() {
    HTTPClient http;
    http.begin("http://127.0.0.1:${UPSTREAM_PORT}/hello");
    int code = http.GET();
    server.send(200, "text/plain", String(code) + " " + http.getString());
    http.end();
  });
  server.begin();
  Serial.println(WiFi.localIP());
}

void loop() { server.handleClient(); }
`;

// A Linux engine: Docker on GitHub's Windows runners runs Windows containers only.
const hasDocker =
  new TextDecoder().decode(Bun.spawnSync(['docker', 'info', '--format', '{{.OSType}}'], { stderr: 'ignore' }).stdout).trim() ===
  'linux';

function pageSocket(origin: string) {
  return class extends WebSocket {
    constructor(url: string) {
      super(url, { headers: { Origin: origin } } as unknown as string[]);
    }
  };
}

describe.skipIf(!hasDocker)('a real sketch through the agent', () => {
  let agent: Agent;
  let client: KahrabaAgent;
  let board: Esp32Board;
  let upstream: ReturnType<typeof Bun.serve>;
  let running = true;
  let loop: Promise<void>;
  let serial = '';

  beforeAll(async () => {
    const wasm = await buildSketchAsync(SKETCH, { cacheDir: '.build' });
    upstream = Bun.serve({ port: UPSTREAM_PORT, hostname: '127.0.0.1', fetch: () => new Response('from the real network') });
    const config = new ConfigStore();
    config.approve(ORIGIN);
    agent = new Agent({
      port: 0,
      config,
      allowLoopback: true,
      log: () => {},
      scan: async () => [{ ssid: 'Home', rssi: -50, channel: 6, secured: true }],
    }).start();
    client = new KahrabaAgent({ url: `ws://127.0.0.1:${agent.port}`, WebSocket: pageSocket(ORIGIN) });
    expect(await client.connect()).toBe('ready');
    const link = client.link();
    board = await Esp32Board.load(
      wasm,
      { ...link.hooks, serialOutput: (_port, bytes) => (serial += new TextDecoder().decode(bytes)) },
      { networks: toWifiNetworks(await client.scan(), { Home: 'secret123' }) },
    );
    link.attach(board);
    // The page's run loop: virtual time in 1 ms steps, real I/O in between.
    loop = (async () => {
      while (running) {
        board.runUntil(board.time + 1000);
        await Bun.sleep(0);
      }
    })();
  }, 600_000);

  afterAll(async () => {
    running = false;
    await loop;
    client?.close();
    await agent?.stop();
    upstream?.stop(true);
  });

  it('serves the sketch page on a real port, to anyone who opens it', async () => {
    const site = await client.link().attach(board).expose({ port: 80 });
    const base = `http://127.0.0.1:${site.port}`;
    // The sketch prints its address once it has joined.
    const end = Date.now() + 10_000;
    while (!serial.includes('192.168.1.50') && Date.now() < end) await Bun.sleep(10);

    const home = await fetch(`${base}/`);
    expect(home.status).toBe(200);
    expect(await home.text()).toBe('<h1>ESP32</h1>');
    expect(await (await fetch(`${base}/led?state=on`)).json()).toEqual({ led: 1 });
    expect(board.pin(2).level).toBe(1);
    expect(await (await fetch(`${base}/led?state=off`)).json()).toEqual({ led: 0 });
  }, 30_000);

  it('lets the sketch reach a real server', async () => {
    const site = await client.link().attach(board).expose({ port: 80 });
    const relayed = await fetch(`http://127.0.0.1:${site.port}/relay`);
    expect(await relayed.text()).toBe('200 from the real network');
  }, 30_000);
});
