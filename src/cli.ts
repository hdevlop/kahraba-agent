#!/usr/bin/env bun
import { version } from '../package.json';
import { Agent } from './agent.js';
import { APP_NAME, COMMAND } from './brand.js';
import { adoptLegacyConfig, CONFIG_PATH, ConfigStore, normalizeOrigin } from './config.js';
import { DEFAULT_PORT } from './protocol.js';
import { scanWifi } from './scan.js';
import { systemSerial } from './serial/index.js';

const HELP = `${COMMAND} ${version}: connects circuits simulated in your browser to this computer.
ESP32 boards reach the real network (WiFi scans, web servers, TCP and UDP); serial parts
reach COM ports (Windows), or TCP ports that programs open as serial ports.

Usage:
  ${COMMAND} [options]          run the agent
  ${COMMAND} scan               list the WiFi networks this computer sees
  ${COMMAND} ports              list the COM ports pages can open
  ${COMMAND} origins            list the pages allowed to use the agent
  ${COMMAND} allow <origin>     allow a page without pairing (e.g. https://example.com)
  ${COMMAND} revoke <origin>    take a page's permission away

Options:
  --port <n>          WebSocket port on 127.0.0.1 (default ${DEFAULT_PORT})
  --allow-loopback    let sketches reach this computer's 127.0.0.1
  --no-serial         keep pages off this computer's COM ports
  --no-mqtt           run without the MQTT broker (broker.kahraba:1883)
  --verbose           log every connection
  --version, --help

Pages pair once: the agent prints a code, the page asks for it. Approved pages are kept in
${CONFIG_PATH}.`;

function fail(message: string): never {
  console.error(`${COMMAND}: ${message}`);
  process.exit(1);
}

const args = process.argv.slice(2);
const flags = new Set(args.filter((arg) => arg.startsWith('--')));
const words = args.filter((arg, i) => !arg.startsWith('--') && args[i - 1] !== '--port');

if (flags.has('--help') || flags.has('-h')) {
  console.log(HELP);
  process.exit(0);
}
if (flags.has('--version')) {
  console.log(version);
  process.exit(0);
}

adoptLegacyConfig();
const config = new ConfigStore(CONFIG_PATH);
const [command, argument] = words;

if (command === 'scan') {
  try {
    const networks = await scanWifi();
    if (!networks.length) console.log('No networks found.');
    for (const n of networks) {
      console.log(`${String(n.rssi).padStart(4)} dBm  ch ${String(n.channel ?? '?').padStart(3)}  ${n.secured ? 'secured' : 'open   '}  ${n.ssid}`);
    }
  } catch (error) {
    fail((error as Error).message);
  }
} else if (command === 'ports') {
  const serial = systemSerial();
  if (!serial) fail(`opening COM ports is not supported on ${process.platform} yet.`);
  const ports = await serial.list();
  if (!ports.length) console.log('No COM ports.');
  for (const port of ports) {
    console.log(`${port.path.padEnd(6)}  ${port.kind.padEnd(9)}  ${port.label}${port.partner ? `  (pair: ${port.partner})` : ''}`);
  }
} else if (command === 'origins') {
  const origins = config.origins();
  console.log(origins.length ? origins.join('\n') : 'No pages are allowed yet.');
} else if (command === 'allow' || command === 'revoke') {
  const origin = normalizeOrigin(argument ?? '');
  if (!origin) fail(`${command} needs a page origin, like https://example.com`);
  if (command === 'allow') {
    config.approve(origin);
    console.log(`Allowed ${origin}.`);
  } else console.log(config.revoke(origin) ? `Revoked ${origin}.` : `${origin} was not allowed.`);
} else if (command === undefined) {
  const portIndex = args.indexOf('--port');
  const port = portIndex >= 0 ? Number(args[portIndex + 1]) : DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535) fail('--port needs a number from 0 to 65535.');
  const known = new Set(['--port', '--allow-loopback', '--no-serial', '--no-mqtt', '--verbose']);
  for (const flag of flags) if (!known.has(flag)) fail(`unknown option ${flag} (see --help)`);

  const agent = new Agent({
    port,
    config,
    version,
    allowLoopback: flags.has('--allow-loopback'),
    allowSerial: !flags.has('--no-serial'),
    mqtt: !flags.has('--no-mqtt'),
    verbose: flags.has('--verbose'),
  });
  try {
    agent.start();
  } catch (error) {
    const code = (error as { code?: string }).code;
    fail(code === 'EADDRINUSE' ? `port ${port} is in use: is ${APP_NAME} already running?` : (error as Error).message);
  }
  console.log(`${COMMAND} ${version} on ws://127.0.0.1:${agent.port}  (Ctrl+C to stop)`);
  const stop = () => {
    void agent.stop().then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
} else {
  fail(`unknown command "${command}" (see --help)`);
}
