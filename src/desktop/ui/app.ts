/**
 * The agent's window: draws the state the agent sends over its control socket, sends back
 * what the person clicks. The main view keeps to what matters all the time (requests, what is
 * connected, the way into KahrabaLab, the ESP pages, the MQTT broker); the rest sits behind the settings button. Every string from
 * a page or a network (origins, names, SSIDs) goes through esc(): this window can approve pages.
 */
import qrcode from 'qrcode-generator';
import { APP_NAME, LAB_NAME } from '../../brand.js';
import { BROKER_HOST, BROKER_PORT } from '../../protocol.js';
import type { SessionView, Settings, UiCommand, UiState } from '../ui-protocol.js';

const token = new URLSearchParams(location.search).get('k') ?? '';
const app = document.getElementById('app')!;
const status = document.getElementById('status')!;
const heading = document.getElementById('heading')!;
const back = document.getElementById('back')!;
const gear = document.getElementById('gear')!;
const logo = document.getElementById('logo')!;

let state: UiState | undefined;
let socket: WebSocket | undefined;
let view: 'main' | 'settings' = 'main';
let showActivity = false;
const qrShown = new Set<string>();
const sections = new Map<string, string>();

const ICON = {
  copy: '<svg viewBox="0 0 24 24"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/></svg>',
  open: '<svg viewBox="0 0 24 24"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>',
  qr: '<svg viewBox="0 0 24 24"><rect x="4" y="4" width="6" height="6"/><rect x="14" y="4" width="6" height="6"/><rect x="4" y="14" width="6" height="6"/><path d="M14 14h2v2h-2zM18 18h2v2h-2zM14 18h2M18 14h2"/></svg>',
  launch: '<svg viewBox="0 0 24 24"><path d="M13 3L5 14h6l-1 7 8-11h-6z"/></svg>',
};

function esc(text: unknown): string {
  return String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

const host = (origin: string) => origin.replace(/^https?:\/\//, '');
const bare = (url: string) => url.replace(/^https?:\/\//, '');
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function send(command: UiCommand): void {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(command));
}

function toast(text: string): void {
  const element = document.createElement('div');
  element.className = 'toast';
  element.textContent = text;
  document.body.append(element);
  setTimeout(() => element.remove(), 1400);
}

function qrSvg(text: string): string {
  const code = qrcode(0, 'M');
  code.addData(text);
  code.make();
  return code.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
}

// ---- Main view

function requests(s: UiState): string {
  return s.sessions
    .filter((session) => session.state === 'pairing')
    .map(
      (session) => `
      <section class="card request">
        <p class="request-title"><b>${esc(host(session.origin))}</b> wants to connect</p>
        <div class="request-row">
          <code class="code" title="Or type this code on the page">${esc(session.code?.replace(/(\d{3})(\d{3})/, '$1 $2') ?? '')}</code>
          <button class="primary" data-action="approve" data-id="${session.id}">Allow</button>
          <button class="danger" data-action="deny" data-id="${session.id}">Deny</button>
        </div>
      </section>`,
    )
    .join('');
}

function sites(s: UiState): string {
  const ready = s.sessions.filter((session) => session.state === 'ready');
  const rows: string[] = [];
  for (const session of ready) {
    for (const listener of session.listeners) {
      const key = `${session.id}:${listener.id}`;
      const phone = listener.urls.find((url) => !url.includes('//localhost'));
      const local = listener.urls.find((url) => url.includes('//localhost')) ?? listener.urls[0] ?? '';
      const shown = phone ?? local;
      rows.push(`
        <div class="site">
          <div class="site-head">
            <span class="site-name">${esc(listener.name ?? 'Board')}</span>
            <code class="grow" title="${esc(shown)}">${esc(bare(shown))}</code>
            <button class="icon" data-action="copy" data-url="${esc(shown)}" title="Copy address">${ICON.copy}</button>
            <a class="icon" href="${esc(local)}" target="_blank" rel="noopener" title="Open here">${ICON.open}</a>
            ${phone ? `<button class="icon ${qrShown.has(key) ? 'on' : ''}" data-action="qr" data-key="${esc(key)}" title="QR code for a phone">${ICON.qr}</button>` : ''}
          </div>
          ${phone && qrShown.has(key) ? `<div class="qr">${qrSvg(phone)}<p class="hint">Scan with a phone on the same WiFi.</p></div>` : ''}
        </div>`);
    }
  }
  // Only once a running sketch serves a page: an empty card says nothing useful.
  if (!rows.length) return '';
  return `
    <section class="card">
      <h2>ESP web pages</h2>
      ${rows.join('')}
    </section>`;
}

/** A newer release: Update downloads it, checks it and installs it, then the agent restarts. */
function updateBanner(s: UiState): string {
  const update = s.update;
  if (!update) return '';
  const downloading = update.state === 'downloading';
  return `
    <section class="card update">
      <div class="update-row">
        <span class="grow"><b>${esc(APP_NAME)} ${esc(update.version)}</b> is out</span>
        <button class="primary small-button" data-action="update" ${downloading ? 'disabled' : ''}>${downloading ? 'Updating…' : 'Update'}</button>
      </div>
      ${
        update.state === 'failed'
          ? `<p class="hint error">${esc(update.error ?? 'The update failed.')}</p>`
          : `<p class="hint">${downloading ? 'Downloading: it restarts by itself when done.' : 'Your settings and allowed pages stay.'}</p>`
      }
    </section>`;
}

/** The way into KahrabaLab: its fast window, the same one its desktop shortcut opens. */
function launcher(): string {
  return `
    <section class="launch">
      <button class="primary launch-button" data-action="open-lab">${ICON.launch}<span>Open ${LAB_NAME}</span></button>
      <p class="hint">A fast window, without browser extensions, and a desktop shortcut to it.</p>
    </section>`;
}

function serial(s: UiState): string {
  const rows: string[] = [];
  for (const session of s.sessions) {
    if (session.state !== 'ready') continue;
    for (const link of session.serial ?? []) {
      const tcp = link.target.startsWith('localhost:');
      const peers = link.peers ?? 0;
      rows.push(`
        <div class="site">
          <div class="site-head">
            <span class="site-name">${esc(link.name ?? 'Part')}</span>
            <code class="grow" title="${esc(link.target)}">${esc(link.target)}</code>
            ${tcp ? `<span class="muted small">${peers ? plural(peers, 'program') : 'no program yet'}</span>` : ''}
            ${tcp ? `<button class="icon" data-action="copy" data-url="${esc(`socket://${link.target}`)}" title="Copy the address for pyserial">${ICON.copy}</button>` : ''}
          </div>
        </div>`);
    }
  }
  if (!rows.length) return '';
  return `
    <section class="card">
      <h2>Serial</h2>
      ${rows.join('')}
    </section>`;
}

/** The broker, once something is on it: what sketches connect to, and who did. */
function mqtt(s: UiState): string {
  const clients = s.mqttClients ?? [];
  if (!clients.length) return '';
  return `
    <section class="card">
      <h2>MQTT broker</h2>
      <div class="site">
        <div class="site-head">
          <code class="grow">${esc(BROKER_HOST)}:${BROKER_PORT}</code>
          <span class="muted small">${plural(clients.length, 'client')}</span>
        </div>
        <p class="muted small">${clients.map(esc).join(', ')}</p>
      </div>
    </section>`;
}

function connected(s: UiState): string {
  const ready = s.sessions.filter((session) => session.state === 'ready');
  if (!ready.length) {
    if (s.sessions.some((session) => session.state === 'pairing')) return '';
    return `
      <p class="connected">
        <span class="dot"></span>
        <span class="grow muted">No simulator connected yet</span>
      </p>`;
  }
  const origins = [...new Set(ready.map((session) => session.origin))];
  const connections = ready.reduce((n, session) => n + session.connections, 0);
  return `
    <p class="connected">
      <span class="dot on"></span>
      <span class="grow">${origins.map((o) => esc(host(o))).join(', ')}</span>
      ${connections ? `<span class="muted">${plural(connections, 'connection')}</span>` : ''}
    </p>`;
}

// ---- Settings view

function toggle(key: keyof Settings, value: boolean, label: string, hint: string, disabled = false): string {
  return `
    <label class="toggle">
      <input type="checkbox" data-setting="${key}" ${value ? 'checked' : ''} ${disabled ? 'disabled' : ''} />
      <span>${label}<small>${hint}</small></span>
    </label>`;
}

function settingsCard(s: UiState): string {
  return `
    <section class="card">
      ${toggle('startWithWindows', s.settings.startWithWindows, 'Start with Windows', s.installed ? 'Waits in the tray when you sign in.' : `Once ${APP_NAME} is installed.`, !s.installed)}
      ${toggle('allowLan', s.settings.allowLan, 'Phones can open ESP pages', 'Devices on your WiFi can open what boards serve.')}
      ${toggle('allowLoopback', s.settings.allowLoopback, 'Sketches can reach this PC', 'Only for a server on this computer at 127.0.0.1.')}
      ${toggle('allowSerial', s.settings.allowSerial, 'Pages can use COM ports', 'Simulated parts talk to USB adapters and boards plugged in here.')}
      ${toggle('allowMqtt', s.settings.allowMqtt, 'MQTT broker', 'Sketches reach it at broker.kahraba:1883.')}
    </section>`;
}

function allowed(s: UiState): string {
  const rows = s.approved.map((origin: string) => {
    const live = s.sessions.some((session: SessionView) => session.origin === origin && session.state === 'ready');
    return `
      <div class="row">
        <span class="dot ${live ? 'on' : ''}"></span>
        <span class="grow">${esc(host(origin))}</span>
        <button class="danger small-button" data-action="revoke" data-origin="${esc(origin)}">Revoke</button>
      </div>`;
  });
  return `
    <section class="card">
      <h2>Allowed pages</h2>
      ${rows.length ? rows.join('') : '<p class="hint">None yet.</p>'}
    </section>`;
}

function bars(rssi: number): string {
  const level = rssi >= -55 ? 4 : rssi >= -67 ? 3 : rssi >= -78 ? 2 : 1;
  return `<span class="bars" title="${rssi} dBm">${[4, 7, 10, 12].map((h, i) => `<i style="height:${h}px" class="${i < level ? 'on' : ''}"></i>`).join('')}</span>`;
}

function wifi(s: UiState): string {
  const list = s.wifi.networks
    .map(
      (n) => `
      <div class="row">
        ${bars(n.rssi)}
        <span class="grow">${esc(n.ssid)}</span>
        <span class="muted small">${n.secured ? '🔒' : 'open'}</span>
      </div>`,
    )
    .join('');
  return `
    <section class="card">
      <h2><span class="grow">WiFi nearby</span>
        <button class="small-button" data-action="rescan" ${s.wifi.scanning ? 'disabled' : ''}>${s.wifi.scanning ? 'Scanning…' : 'Rescan'}</button>
      </h2>
      ${s.wifi.error ? `<p class="hint">${esc(s.wifi.error)}</p>` : list || `<p class="hint">${s.wifi.scanning ? 'Scanning…' : 'No networks found.'}</p>`}
    </section>`;
}

function activity(s: UiState): string {
  const items = [...s.activity]
    .reverse()
    .slice(0, 60)
    .map((entry) => `<li class="${entry.level}"><time>${time(entry.time)}</time><span>${esc(entry.text)}</span></li>`)
    .join('');
  return `
    <section class="card">
      <h2><span class="grow">Activity</span>
        <button class="small-button" data-action="activity">${showActivity ? 'Hide' : 'Show'}</button>
      </h2>
      ${showActivity ? (items ? `<ul class="log">${items}</ul>` : '<p class="hint">Nothing yet.</p>') : ''}
    </section>`;
}

function about(s: UiState): string {
  return `
    <div class="about">
      <span class="grow mono">v${esc(s.version)} · port ${s.port}</span>
      <button class="danger small-button" data-action="quit">Quit ${APP_NAME}</button>
    </div>`;
}

// ---- Drawing

function render(): void {
  const s = state;
  if (!s) return;
  const asking = s.sessions.filter((x) => x.state === 'pairing').length;
  const live = new Set(s.sessions.filter((x) => x.state === 'ready').map((x) => x.origin)).size;
  status.className = `pill ${asking ? 'pairing' : live ? 'ready' : ''}`;
  status.textContent = asking ? 'Asking' : live ? 'Connected' : 'Waiting';

  const settings = view === 'settings';
  back.hidden = !settings;
  logo.style.display = settings ? 'none' : '';
  gear.hidden = settings;
  status.hidden = settings;
  heading.textContent = settings ? 'Settings' : APP_NAME;

  const parts: [string, string][] = settings
    ? [
        ['settings', settingsCard(s)],
        ['allowed', allowed(s)],
        ['wifi', wifi(s)],
        ['activity', activity(s)],
        ['about', about(s)],
      ]
    : [
        ['update', updateBanner(s)],
        ['requests', requests(s)],
        ['connected', connected(s)],
        ['launch', launcher()],
        ['sites', sites(s)],
        ['serial', serial(s)],
        ['mqtt', mqtt(s)],
      ];
  const keys = parts.map(([key]) => key).join();
  if (app.dataset.keys !== keys) {
    app.dataset.keys = keys;
    app.replaceChildren();
    sections.clear();
  }
  for (const [key, html] of parts) {
    let element = app.querySelector<HTMLElement>(`[data-section="${key}"]`);
    if (!element) {
      element = document.createElement('div');
      element.dataset.section = key;
      element.style.display = 'contents';
      app.append(element);
    }
    // Only what changed is redrawn, so focus and scroll stay put elsewhere.
    if (sections.get(key) !== html) {
      sections.set(key, html);
      element.innerHTML = html;
    }
  }
}

document.addEventListener('click', (event) => {
  const target = (event.target as HTMLElement).closest<HTMLElement>('[data-action]');
  if (!target) return;
  const { action, id, origin, url, key } = target.dataset;
  switch (action) {
    case 'view':
      view = target.dataset.view === 'settings' ? 'settings' : 'main';
      if (view === 'settings' && state && !state.wifi.networks.length) send({ cmd: 'rescan' });
      return render();
    case 'approve':
    case 'deny':
      return send({ cmd: action, session: Number(id) });
    case 'revoke':
      if (origin && confirm(`Take ${host(origin)}'s permission away? It will have to ask again.`)) send({ cmd: 'revoke', origin });
      return;
    case 'rescan':
      return send({ cmd: 'rescan' });
    case 'open-lab':
      send({ cmd: 'open-lab' });
      return toast(`Opening ${LAB_NAME}…`);
    case 'update':
      return send({ cmd: 'update' });
    case 'copy':
      if (url) void navigator.clipboard.writeText(url).then(() => toast('Copied'));
      return;
    case 'qr':
      if (key) qrShown.has(key) ? qrShown.delete(key) : qrShown.add(key);
      return render();
    case 'activity':
      showActivity = !showActivity;
      return render();
    case 'quit':
      if (confirm(`Quit ${APP_NAME}? Simulated circuits lose this computer until you start it again.`)) send({ cmd: 'quit' });
      return;
  }
});

app.addEventListener('change', (event) => {
  const input = event.target as HTMLInputElement;
  const key = input.dataset.setting as keyof Settings | undefined;
  if (key) send({ cmd: 'setting', key, value: input.checked });
});

function connect(): void {
  socket = new WebSocket(`ws://${location.host}/ui/ws?k=${encodeURIComponent(token)}`);
  socket.onmessage = (event) => {
    state = JSON.parse(event.data as string) as UiState;
    document.querySelector('.gone')?.remove();
    render();
  };
  socket.onclose = () => {
    if (!document.querySelector('.gone')) {
      const gone = document.createElement('div');
      gone.className = 'gone';
      gone.innerHTML = `<h1>${APP_NAME} stopped</h1><p class="hint">Start it again from the Start menu.</p>`;
      document.body.append(gone);
    }
    setTimeout(connect, 2000);
  };
}

connect();
