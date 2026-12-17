# KahrabaLab for Windows

KahrabaLab's simulator in a window of its own, with Kahraba Agent built in: one program to
install, and no pairing code for KahrabaLab itself. The agent is the one in `../src`, running on
Electron's Node (see `Agent.listen`).

```sh
bun install
node node_modules/electron/install.js   # only if Electron's download was skipped
bun run start                           # build, then open the app
KAHRABALAB_URL=http://localhost:3000 bun run start   # against a local KahrabaLab
```

What the app does beyond showing the site:

- **The agent** on 127.0.0.1:47321, with KahrabaLab's origin approved. Other pages that ask to
  connect (a browser tab) get an Allow / Deny box. If the separate Kahraba Agent holds the port,
  the app asks it to quit and takes over; both share `~/.kahraba-agent/config.json`.
- **Web Serial** for Upload and the serial monitor: `navigator.serial.requestPort()` shows a box
  listing the ports, and only KahrabaLab's origin may use them.
- **Only KahrabaLab in the window**: other sites open in the person's browser.
- **The tray**: open the window, the agent's settings, Start with Windows (installed app only),
  Quit. Closing the window quits, unless the app was started with Windows (`--background`).
- **The user agent** ends with `KahrabaLabDesktop/<version>`, so the site can tell it runs in
  the app.
- **`kahraba://` links** (installed app only): `kahraba://start` makes sure the app runs,
  `kahraba://open` also shows the window.

Its log is `%APPDATA%\KahrabaLab\kahrabalab.log`.

## Installer and updates

```sh
bun run dist    # release/KahrabaLab-Setup.exe, its .blockmap and latest.yml
```

The installer is per-user (no admin rights), puts shortcuts on the desktop and in the Start
menu, and opens the app when done. On its first run the installed app uninstalls the separate
Kahraba Agent, if there is one, and registers `kahraba://` for itself. Uninstalling removes the
link and the Start with Windows entry too (`build/installer.nsh`); allowed pages and settings
stay in `~/.kahraba-agent`.

Updates come from the rolling **desktop** release of this repository: installed apps read
`latest.yml` there, download the new installer in the background, and ask to restart (or install
when the app quits). To release, bump `version` in this folder's package.json, commit, and push a
`desktop-vX.Y.Z` tag: `.github/workflows/desktop-release.yml` builds and uploads. The desktop
release is a pre-release, so the repository's latest release stays Kahraba Agent's, which its own
updates read. The download link for the site never changes:
`https://github.com/hdevlop/kahraba-agent/releases/download/desktop/KahrabaLab-Setup.exe`.

Builds are unsigned for now, so Windows SmartScreen warns on the first run ("More info" > "Run
anyway").
