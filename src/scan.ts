import { percentToDbm, type ScannedNetwork } from './protocol.js';

/**
 * Lists the WiFi networks the computer sees, with the operating system's own tool: netsh on
 * Windows, nmcli on Linux, system_profiler on macOS.
 */
export async function scanWifi(platform: NodeJS.Platform = process.platform): Promise<ScannedNetwork[]> {
  if (platform === 'win32') {
    // chcp 65001: UTF-8 output, or SSIDs with accents arrive in the console's code page.
    const { code, out } = await run(['cmd', '/d', '/c', 'chcp 65001 >nul && netsh wlan show networks mode=bssid']);
    const networks = parseNetsh(out);
    if (networks.length || /^SSID \d+/m.test(out) || code === 0) return networks;
    throw new Error(
      `netsh could not list WiFi networks: ${out.trim() || `exit code ${code}`}\n` +
        'If Windows asks for location access: Settings > Privacy & security > Location > ' +
        'turn on "Let desktop apps access your location".',
    );
  }
  if (platform === 'linux') {
    const { code, out } = await run(['nmcli', '-t', '-e', 'yes', '-f', 'SSID,BSSID,SIGNAL,CHAN,SECURITY', 'device', 'wifi', 'list']);
    if (code !== 0) throw new Error(`nmcli could not list WiFi networks: ${out.trim() || `exit code ${code}`}`);
    return parseNmcli(out);
  }
  if (platform === 'darwin') {
    const { code, out } = await run(['system_profiler', 'SPAirPortDataType', '-json']);
    if (code !== 0) throw new Error(`system_profiler could not list WiFi networks: exit code ${code}`);
    return parseSystemProfiler(out);
  }
  throw new Error(`WiFi scanning is not supported on ${platform}.`);
}

async function run(command: string[]): Promise<{ code: number; out: string }> {
  try {
    const child = Bun.spawn(command, { stdout: 'pipe', stderr: 'pipe', windowsHide: true });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code, out: out || err };
  } catch (error) {
    throw new Error(`Could not run ${command[0]}: ${(error as Error).message}`);
  }
}

/** Keeps the strongest entry per SSID and BSSID, strongest first; hidden networks go. */
function tidy(networks: ScannedNetwork[]): ScannedNetwork[] {
  const seen = new Map<string, ScannedNetwork>();
  for (const network of networks) {
    if (!network.ssid) continue;
    const key = `${network.ssid}\n${network.bssid ?? ''}`;
    const known = seen.get(key);
    if (!known || known.rssi < network.rssi) seen.set(key, network);
  }
  return [...seen.values()].sort((a, b) => b.rssi - a.rssi);
}

// Words for "open" and "none" in netsh's translations: its labels are translated, so the parser
// goes by layout, and only the authentication value needs reading.
const OPEN = /^(open|ouvrir|ouvert|offen|abierta|aperta|aberta|otwarte|open systeem|açık|открыт|owe)/i;

/**
 * `netsh wlan show networks mode=bssid`. Labels are translated, so this goes by layout:
 * "SSID n : name", then network type, authentication and encryption; each "BSSID n : address"
 * is followed by a signal line (a percentage) and, at the same indent, the channel (the first
 * plain number from 1 up).
 */
export function parseNetsh(text: string): ScannedNetwork[] {
  const networks: ScannedNetwork[] = [];
  let ssid: string | undefined;
  let details: string[] = [];
  let bss: { bssid: string; percent?: number; channel?: number; indent?: number } | undefined;

  const flush = () => {
    if (ssid !== undefined && bss?.percent !== undefined) {
      const auth = details[1] ?? '';
      networks.push({
        ssid,
        bssid: bss.bssid.toUpperCase(),
        rssi: percentToDbm(bss.percent),
        ...(bss.channel !== undefined ? { channel: bss.channel } : {}),
        secured: !OPEN.test(auth),
      });
    }
    bss = undefined;
  };

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    const network = /^SSID \d+\s*:\s?(.*)$/.exec(line);
    if (network) {
      flush();
      ssid = network[1] ?? '';
      details = [];
      continue;
    }
    if (ssid === undefined) continue;
    const station = /^\s+BSSID \d+\s*:\s*([0-9a-fA-F:]{17})/.exec(line);
    if (station) {
      flush();
      bss = { bssid: station[1] ?? '' };
      continue;
    }
    const field = /^(\s+)([^:]+?)\s*:\s*(.*)$/.exec(line);
    if (!field) continue;
    const [, indent = '', , value = ''] = field;
    if (!bss) {
      details.push(value.trim());
      continue;
    }
    if (bss.percent === undefined) {
      const percent = /^(\d+)\s*%$/.exec(value.trim());
      if (percent) {
        bss.percent = Number(percent[1]);
        bss.indent = indent.length;
      }
      continue;
    }
    if (bss.channel === undefined && indent.length === bss.indent && /^\d+$/.test(value.trim())) {
      const channel = Number(value.trim());
      if (channel >= 1 && channel <= 233) bss.channel = channel;
    }
  }
  flush();
  return tidy(networks);
}

/** Splits an nmcli terse line on ':' that is not escaped ('\:'), unescaping as it goes. */
function splitTerse(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '\\' && i + 1 < line.length) current += line[++i];
    else if (char === ':') {
      fields.push(current);
      current = '';
    } else current += char;
  }
  fields.push(current);
  return fields;
}

/** `nmcli -t -e yes -f SSID,BSSID,SIGNAL,CHAN,SECURITY device wifi list`. */
export function parseNmcli(text: string): ScannedNetwork[] {
  const networks: ScannedNetwork[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [ssid = '', bssid = '', signal = '', channel = '', security = ''] = splitTerse(line);
    const percent = Number(signal);
    if (!Number.isFinite(percent)) continue;
    networks.push({
      ssid,
      ...(bssid ? { bssid: bssid.toUpperCase() } : {}),
      rssi: percentToDbm(percent),
      ...(Number(channel) > 0 ? { channel: Number(channel) } : {}),
      secured: security.trim() !== '' && security.trim() !== '--',
    });
  }
  return tidy(networks);
}

interface ProfilerNetwork {
  _name?: string;
  spairport_network_channel?: string | number;
  spairport_security_mode?: string;
  spairport_signal_noise?: string;
}

/**
 * `system_profiler SPAirPortDataType -json`: the joined network and the others nearby. macOS
 * gives no BSSID, and hides names ("<redacted>") from apps without location access.
 */
export function parseSystemProfiler(text: string): ScannedNetwork[] {
  const data = JSON.parse(text) as {
    SPAirPortDataType?: { spairport_airport_interfaces?: Record<string, unknown>[] }[];
  };
  const networks: ScannedNetwork[] = [];
  for (const entry of data.SPAirPortDataType ?? []) {
    for (const face of entry.spairport_airport_interfaces ?? []) {
      const current = face.spairport_current_network_information as ProfilerNetwork | undefined;
      const others = (face.spairport_airport_other_local_wireless_networks as ProfilerNetwork[] | undefined) ?? [];
      for (const network of current ? [current, ...others] : others) {
        const name = network._name ?? '';
        if (!name || name === '<redacted>') continue;
        const dbm = /(-?\d+)\s*dBm/.exec(network.spairport_signal_noise ?? '');
        const channel = Number.parseInt(String(network.spairport_network_channel ?? ''), 10);
        const security = network.spairport_security_mode ?? '';
        networks.push({
          ssid: name,
          rssi: dbm ? Number(dbm[1]) : -70,
          ...(channel > 0 ? { channel } : {}),
          secured: security !== '' && !/_none$|^none$/i.test(security),
        });
      }
    }
  }
  return tidy(networks);
}
