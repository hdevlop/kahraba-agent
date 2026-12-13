# Kahraba Agent

KahrabaLab's small program for your computer. Browsers cannot scan WiFi, open ports or reach
devices on their own, so a page alone cannot connect a simulated circuit to the world: the agent
does it for the page, once you allow that page.

Today it connects simulated ESP32 boards
([@hdevlop/esp32-wasm](https://www.npmjs.com/package/@hdevlop/esp32-wasm)) to the real network,
and simulated serial parts (a USB serial adapter, an HC-05) to real COM ports, and it runs an
MQTT broker the sketches can use. Each new kind of bridge is added to this same agent, so you install one program and allow each
page once.

**Formerly espagent.** Installing Kahraba Agent removes espagent and keeps the pages it allowed
and its settings. The old `@hdevlop/espagent` package is deprecated in favour of this one.

## ESP32 boards on the real network

With the agent running, a sketch in the browser can:

- **scan your real WiFi**: `WiFi.scanNetworks()` lists the networks your computer sees
- **serve its web page on a real port**: open it at `http://localhost:8080`, or from your phone
  at `http://<computer's LAN address>:8080`. Links, forms, `fetch()` and WebSockets all work,
  because the agent forwards raw TCP.
- **reach real servers**: `WiFiClient`, `HTTPClient`, MQTT, raw TCP and UDP go out through your
  computer, with no CORS limits, to the internet or to devices on your LAN

## A built-in MQTT broker

The agent runs an MQTT broker (from 0.6), so a sketch can use MQTT with nothing else installed.
In the sketch, use the name `broker.kahraba` and port 1883:

```cpp
mqtt.setServer("broker.kahraba", 1883);   // PubSubClient
```

The agent hands that connection straight to its own broker. It opens no port on this computer
and none on your network, and the name means nothing to any other program. Every page and board
connected to the agent shares the one broker, so two simulated ESP32 boards can talk to each
other, and the page can publish and subscribe too (see `agent.mqttPublish` below). The agent's
window lists the clients connected.

It speaks MQTT 3.1.1 (and 3.1), with QoS 0 and 1, retained messages, `+` and `#` filters,
keep-alive and last will. QoS 2 is accepted and delivered as QoS 1. It keeps no sessions: a
client that asks to keep one gets a new one and subscribes again, as PubSubClient does. It
takes up to 50 clients, messages up to 256 KB, and keeps up to 1000 retained messages (8 MB),
in memory only: they are gone when the agent restarts.

## Serial parts on real COM ports

A simulated part's UART can reach:

- **a real COM port** (Windows): a USB serial adapter, a real Arduino plugged in by USB, a
  Bluetooth serial port. It works in every browser, and the page needs no port picker. The
  agent opens the port at 8N1, with DTR and RTS on like the Arduino IDE, so a real Uno restarts
  when the port opens.
- **a TCP port on this computer**, for programs: pyserial opens it as
  `serial.serial_for_url("socket://localhost:7001")`, PuTTY as a Raw connection, Node-RED with
  its TCP nodes. No driver to install. Every program connected hears the part, and the part
  hears all of them.

A COM port can be held by one program at a time: close the Arduino IDE's serial monitor before
the page opens the same port. Programs that only take a COM port (not a TCP address) need a
virtual pair from a virtual serial port driver, or two USB serial adapters wired TX to RX.

## The Windows app

`KahrabaAgent.exe` is the agent as a tray app. Run it once: it installs itself for the current user
(no admin rights), into `%LOCALAPPDATA%\Programs\KahrabaAgent`. It also adds a Start menu
shortcut, an entry in Settings › Apps for uninstalling, and the `kahraba://` link.

- **The tray icon** shows the status: grey when no page is connected, green when one is, and
  blinking coral when a page asks to connect. Click it to open the window. Right-click it for
  Open KahrabaLab, Open Kahraba Agent and Quit.
- **The window** shows what matters all the time: pairing requests (with Allow and Deny),
  which page is connected, **Open KahrabaLab**, and, while a sketch serves one, the ESP web
  pages with Copy, Open and a QR code for phones. The ⚙ button opens the rest: the settings,
  allowed pages (Revoke), WiFi nearby, the activity log and Quit.
- **Open KahrabaLab** opens kahrabalab.com's editor in a window without browser extensions
  (see below), the same window as the desktop shortcut KahrabaLab makes, and sends the
  agent's window to the tray.
- **Updates** (0.5.2 and later): the installed app looks for a newer release on GitHub when it
  starts and once a day. When there is one, the window shows **Update** and the tray says so.
  Update downloads the new `KahrabaAgent.exe`, checks it against the SHA-256 digest GitHub
  publishes for the file, and installs it; the agent restarts on the new version with its
  settings and allowed pages. Nothing is installed without that click.
- **Minimizing or closing** the window sends it to the tray; the agent keeps running.
- **A page asking to connect** opens the window by itself.
- **Settings:** Start with Windows (off by default), whether phones can open ESP pages (on),
  whether sketches can reach this PC's localhost (off), whether pages can use COM ports (on), and
  the MQTT broker (on). Turning the broker on or off makes connected pages reconnect.
- **From a web page:** a link to `kahraba://start` starts the agent in the tray, and
  `kahraba://open` opens its window. The browser asks for permission first.

The window is Microsoft Edge in app mode, showing a page the agent serves, so it needs no
browser engine of its own. Where Edge was removed (Windows LTSC or IoT), it is Chrome in app
mode; with neither, the default browser opens the page.

**A page in a window of its own** (0.5 and later): a paired page can ask the agent to open its
own site in Chrome (or Edge, without Chrome) in app mode, in a browser profile the agent keeps
in `%LOCALAPPDATA%\KahrabaAgent\app-chrome` (or `app-edge`), with extensions turned off. Ad
blockers and screen recorders installed in the person's own profile then no longer run in
that page, which keeps a busy page fast. The page can also ask for a desktop shortcut that
opens the same window, so later it opens with a double click, without the agent. That profile
has its own sign-ins and site data: the person signs in to the site once there.

| Command line | Effect |
|---|---|
| `KahrabaAgent.exe --background` | Start in the tray, without the window. |
| `KahrabaAgent.exe --quit` | Stop the running agent. |
| `KahrabaAgent.exe --uninstall [--quiet]` | Remove it (`--quiet`: no message box). |
| `KahrabaAgent.exe --portable` | Run from where it is, without installing. |

The log and the running instance's details are kept in `%LOCALAPPDATA%\KahrabaAgent`. Allowed pages
and settings are kept in `~/.kahraba-agent/config.json` and survive an uninstall.

**Signing:** Windows 11 with Smart App Control blocks unsigned programs downloaded from the
web outright. Sign `KahrabaAgent.exe` before giving it to others. Defender also scans the 110 MB
executable on its first run, so that first start takes several seconds.

## The command line

```sh
bunx @hdevlop/kahraba-agent          # or a downloaded CLI build, e.g. kahraba-agent-linux-x64
kahraba-agent scan                   # check that WiFi scanning works on this computer
kahraba-agent ports                  # the COM ports pages can open (Windows)
```

It listens on `ws://127.0.0.1:47321`, only on this computer.

| Option | Effect |
|---|---|
| `--port <n>` | Use another WebSocket port. |
| `--allow-loopback` | Let sketches reach `127.0.0.1` (see Security). |
| `--no-serial` | Keep pages off this computer's COM ports. |
| `--no-mqtt` | Run without the MQTT broker. |
| `--verbose` | Log every connection. |

## Pairing

The first time a page connects, the agent shows a 6-digit code: in the Windows app's window,
with an Allow button, or printed by the command line. Either the person types the code on the
page, or clicks Allow. Once paired, the agent remembers the page's origin (in
`~/.kahraba-agent/config.json`).

**Deny** in the app turns the page away for a minute and makes its client stop reconnecting.
**Revoke** does the same for a page that was allowed. Either way, the client's `denied` field
says why.

```sh
kahraba-agent origins                # pages that are allowed
kahraba-agent allow https://example.com
kahraba-agent revoke https://example.com
```

## In the page

```ts
import { Esp32Board, httpOverFetch } from '@hdevlop/esp32-wasm';
import { KahrabaAgent, toWifiNetworks } from '@hdevlop/kahraba-agent';

const agent = new KahrabaAgent({ reconnect: true });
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
  the page can show "start Kahraba Agent".
- **`link.hooks`** provides `tcpConnect` and `udpSend`. While the agent is away, they use the
  `fallback`. NTP (port 123) stays with the board unless you pass `ntp: 'agent'`.
- **`link.expose({ port, listenPort, lan, name })`** opens a real port leading to the sketch's
  `port`. `name` labels it in the agent's window. With `lan`, phones can open it too, unless
  the person turned that off in the agent. A request that arrives while the sketch is not on
  WiFi, or has no server on that port, gets a 503 page explaining why.
- **`agent.supports('serial')`** says whether this agent can open COM ports (Windows, turned
  on in its settings); `'serial-tcp'` whether it serves serial links as TCP ports (0.3 and
  later); `'serial-signals'` whether it sets a COM port's DTR and RTS lines (0.4 and later).
- **`agent.serialPorts()`** lists COM ports: `{ path: 'COM5', kind: 'usb', label }`. `kind` is
  `usb`, `bluetooth`, `virtual` (with the `partner` end of the pair), `builtin` or `other`.
- **`agent.openSerial(path, baud, { name })`** and **`agent.serveSerial({ port, name })`**
  resolve a `SerialLink`: `write(bytes)`, `onData`, `setBaud(baud)`, `close()`. `onClose` tells
  why it ended on its own (unplugged, the agent quit). A served link has `port` and `peers`,
  the programs connected; `port` is the one asked for, or a free one when it is taken.
  `link.setSignals({ dtr, rts })` raises or drops a COM port's lines: dropping both for a
  moment, then raising them, resets an Uno into its bootloader, as avrdude does.
- **`agent.openAppWindow(path, { shortcut, icon })`** (when `agent.supports('app-window')`,
  the Windows app from 0.5) opens `path` on the page's own origin in a window without
  extensions. `shortcut` names a desktop shortcut to the same window, and `icon` is a PNG's
  path on the same origin for its icon. It resolves `{ shortcut }`: whether the shortcut was
  made. A page opens at most one window every 3 seconds.
- **`agent.mqttSubscribe(filter)`**, **`agent.mqttUnsubscribe(filter)`** and
  **`agent.mqttPublish(topic, text, { retain })`** (when `agent.supports('mqtt-broker')`, from
  0.6) put the page on the agent's broker. `agent.onMqttMessage` gets `{ topic, payload,
  retain }` for what its filters take, retained messages first. Payloads travel as text
  (UTF-8). `agent.mqttClients` lists the client ids connected, and `agent.onMqttClients`
  tells when they change. Subscriptions are made again when the agent comes back.
- **`toWifiNetworks(scan, passwords)`** turns scan results into the board's `networks`. The board
  checks passwords against what the page gives it, so ask the person for the password of the
  network the sketch joins.

## Security

- The agent listens on 127.0.0.1 only, and accepts only web pages that have been paired. A
  browser always sends the page's origin with a WebSocket, and a page cannot forge it.
- Opening the sketch to the LAN (`lan: true`) is something the page asks for explicitly.
  Windows may show a firewall prompt the first time.
- COM ports: a paired page can open any COM port it lists. Turn that off in the app's
  settings, or with `--no-serial`. Serial links served as TCP ports listen on 127.0.0.1 only.
- App windows: a paired page can open only its own origin, never another site, and at most
  one window every 3 seconds. The shortcut's name is cleaned to a plain file name, and its
  icon is fetched from the page's own origin and used only if it is a PNG.
- Sketches cannot reach this computer's loopback (`localhost`, `127.0.0.1`) unless you pass
  `--allow-loopback`, so a page cannot use the agent to reach services that only listen
  locally. This matches a real ESP32, where `localhost` is the board itself: a broker on this
  computer is reached at its LAN address, which works.
- The MQTT broker is reached only through the agent, by paired pages and the sketches they
  run: it listens on no port. It does not check user names or passwords, because nothing
  outside the agent can reach it.

## Code signing policy

Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by
[SignPath Foundation](https://signpath.org).

The Windows builds (`KahrabaAgent.exe` and `kahraba-agent-cli-windows-x64.exe`) are built from
this repository by GitHub Actions on GitHub-hosted runners
([`.github/workflows/release.yml`](.github/workflows/release.yml)) and signed through SignPath.
Only those builds are signed, and each release's signing is approved by hand.

Team roles:

- Authors (commit to the source without further review): [hdevlop](https://github.com/hdevlop)
- Reviewers (review changes from anyone else, such as pull requests): [hdevlop](https://github.com/hdevlop)
- Approvers (approve each signing request): [hdevlop](https://github.com/hdevlop)

Every team member uses multi-factor authentication on GitHub and SignPath.

### Privacy policy

This program will not transfer any information to other networked systems unless
specifically requested by the user or the person installing or operating it. It connects
only to web pages the person paired with it, and reaches the network, COM ports or programs
only when such a page's simulated circuit asks for it, as described above. The one exception
is the update check: the Windows app asks GitHub's API for this repository's latest release
when it starts and once a day, sending nothing beyond that request, and downloads a release
only when the person clicks Update.

## Platforms

| | WiFi scan uses | Notes |
|---|---|---|
| Windows | `netsh wlan` | Windows 11 may require Location to be on for desktop apps. |
| Linux | `nmcli` (NetworkManager) | |
| macOS | `system_profiler` | No BSSID. Names may be hidden without location access. |

COM ports open on Windows only, for now; serial links as TCP ports work everywhere.

Browsers: Chrome and Edge allow a page served over HTTPS to connect to the agent, and may ask
once for permission to reach local network devices. Safari may block it.

## Develop

```sh
bun install
bun test               # the end-to-end test compiles a sketch with Docker; skipped without Docker
bun run typecheck
bun run build          # dist/: the browser client (client.js) and the CLI (cli.js)
bun run compile        # bin/: the Windows app and the CLI builds for Windows, Linux and macOS
bun run sign           # signs the Windows builds with your own certificate (see scripts/sign.ts);
                       # releases are signed by SignPath instead (see Code signing policy)
bun run compile desktop  # bin/KahrabaAgent.exe only
bun run desktop        # the Windows app from source, without installing
bun run icon           # redraws assets/kahraba-agent.ico and the window's icon.png
```
