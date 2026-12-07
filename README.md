# espagent

A small program that runs on your computer and connects simulated ESP32 boards
([@hdevlop/esp32-wasm](https://www.npmjs.com/package/@hdevlop/esp32-wasm)) in a web page to the
real network. Browsers cannot scan WiFi or open ports, so a page cannot do this alone.

With the agent running, a sketch in the browser can:

- **scan your real WiFi**: `WiFi.scanNetworks()` lists the networks your computer sees
- **serve its web page on a real port**: open it at `http://localhost:8080`, or from your phone
  at `http://<computer's LAN address>:8080`. Links, forms, `fetch()` and WebSockets all work,
  because the agent forwards raw TCP.
- **reach real servers**: `WiFiClient`, `HTTPClient`, MQTT, raw TCP and UDP go out through your
  computer, with no CORS limits, to the internet or to devices on your LAN

## The Windows app

`espagent.exe` is the agent as a tray app. Run it once: it installs itself for the current user
(no admin rights), into `%LOCALAPPDATA%\Programs\espagent`. It also adds a Start menu
shortcut, an entry in Settings › Apps for uninstalling, and the `espagent://` link.

- **The tray icon** shows the status: grey when no page is connected, green when one is, and
  blinking coral when a page asks to connect. Click it to open the window. Right-click it for
  Open and Quit.
- **The window** shows what matters all the time: pairing requests (with Allow and Deny), the
  ESP web pages with Copy, Open and a QR code for phones, and which page is connected. The
  ⚙ button opens the rest: the settings, allowed pages (Revoke), WiFi nearby, the activity log
  and Quit.
- **Minimizing or closing** the window sends it to the tray; the agent keeps running.
- **A page asking to connect** opens the window by itself.
- **Settings:** Start with Windows (off by default), whether phones can open ESP pages (on), and
  whether sketches can reach this PC's localhost (off).
- **From a web page:** a link to `espagent://start` starts the agent in the tray, and
  `espagent://open` opens its window. The browser asks for permission first.

The window is Microsoft Edge in app mode, showing a page the agent serves, so it needs no
browser engine of its own.

| Command line | Effect |
|---|---|
| `espagent.exe --background` | Start in the tray, without the window. |
| `espagent.exe --quit` | Stop the running agent. |
| `espagent.exe --uninstall [--quiet]` | Remove it (`--quiet`: no message box). |
| `espagent.exe --portable` | Run from where it is, without installing. |

The log and the running instance's details are kept in `%LOCALAPPDATA%\espagent`. Allowed pages
and settings are kept in `~/.espagent/config.json` and survive an uninstall.

**Signing:** Windows 11 with Smart App Control blocks unsigned programs downloaded from the
web outright. Sign `espagent.exe` before giving it to others. Defender also scans the 110 MB
executable on its first run, so that first start takes several seconds.

## The command line

```sh
bunx @hdevlop/espagent          # or a downloaded CLI build, e.g. espagent-linux-x64
espagent scan                   # check that WiFi scanning works on this computer
```

It listens on `ws://127.0.0.1:47321`, only on this computer.

| Option | Effect |
|---|---|
| `--port <n>` | Use another WebSocket port. |
| `--allow-loopback` | Let sketches reach `127.0.0.1` (see Security). |
| `--verbose` | Log every connection. |

## Pairing

The first time a page connects, the agent shows a 6-digit code: in the Windows app's window,
with an Allow button, or printed by the command line. Either the person types the code on the
page, or clicks Allow. Once paired, the agent remembers the page's origin (in
`~/.espagent/config.json`).

**Deny** in the app turns the page away for a minute and makes its client stop reconnecting.
**Revoke** does the same for a page that was allowed. Either way, the client's `denied` field
says why.

```sh
espagent origins                # pages that are allowed
espagent allow https://example.com
espagent revoke https://example.com
```

## In the page

```ts
import { Esp32Board, httpOverFetch } from '@hdevlop/esp32-wasm';
import { EspAgent, toWifiNetworks } from '@hdevlop/espagent';

const agent = new EspAgent({ reconnect: true });
agent.onStatus = (status) => render(status); // 'offline' | 'connecting' | 'pairing' | 'ready'
if ((await agent.connect()) === 'pairing') await agent.pair(await askUserForCode());

// One link per board. Without the agent, the fallback still answers HTTP with fetch().
const link = agent.link({ fallback: { tcpConnect: httpOverFetch() } });
const board = await Esp32Board.load(wasm, { ...myHost, ...link.hooks }, {
  networks: toWifiNetworks(await agent.scan(), { 'My WiFi': 'password-the-user-typed' }),
});
link.attach(board);

const site = await link.expose({ port: 80, listenPort: 8080, lan: true, name: 'U1' });
site.urls; // ['http://localhost:8080', 'http://192.168.1.23:8080']
site.onChange = () => render(site); // e.g. the agent restarted: it listens again on the same port
```

Keep the board running (`runUntil`) as usual. Connections are served between runs.

- **`agent.connect()`** resolves `'ready'` or `'pairing'`. It rejects when no agent answers, so
  the page can show "start espagent".
- **`link.hooks`** provides `tcpConnect` and `udpSend`. While the agent is away, they use the
  `fallback`. NTP (port 123) stays with the board unless you pass `ntp: 'agent'`.
- **`link.expose({ port, listenPort, lan, name })`** opens a real port leading to the sketch's
  `port`. `name` labels it in the agent's window. With `lan`, phones can open it too, unless
  the person turned that off in the agent. A request that arrives while the sketch is not on
  WiFi, or has no server on that port, gets a 503 page explaining why.
- **`toWifiNetworks(scan, passwords)`** turns scan results into the board's `networks`. The board
  checks passwords against what the page gives it, so ask the person for the password of the
  network the sketch joins.

## Security

- The agent listens on 127.0.0.1 only, and accepts only web pages that have been paired. A
  browser always sends the page's origin with a WebSocket, and a page cannot forge it.
- Opening the sketch to the LAN (`lan: true`) is something the page asks for explicitly.
  Windows may show a firewall prompt the first time.
- Sketches cannot reach this computer's loopback (`localhost`, `127.0.0.1`) unless you pass
  `--allow-loopback`, so a page cannot use the agent to reach services that only listen
  locally. This matches a real ESP32, where `localhost` is the board itself: a broker on this
  computer is reached at its LAN address, which works.

## Platforms

| | WiFi scan uses | Notes |
|---|---|---|
| Windows | `netsh wlan` | Windows 11 may require Location to be on for desktop apps. |
| Linux | `nmcli` (NetworkManager) | |
| macOS | `system_profiler` | No BSSID. Names may be hidden without location access. |

Browsers: Chrome and Edge allow a page served over HTTPS to connect to the agent, and may ask
once for permission to reach local network devices. Safari may block it.

## Develop

```sh
bun install
bun test               # the end-to-end test compiles a sketch with Docker; skipped without Docker
bun run typecheck
bun run build          # dist/: the browser client (client.js) and the CLI (cli.js)
bun run compile        # bin/: the Windows app and the CLI builds for Windows, Linux and macOS
bun run compile desktop  # bin/espagent.exe only
bun run desktop        # the Windows app from source, without installing
bun run icon           # redraws assets/espagent.ico and the window's icon.png
```
