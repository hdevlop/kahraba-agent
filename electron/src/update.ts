/**
 * Updates from the rolling "desktop" release of hdevlop/kahraba-agent (electron-builder.yml's
 * publish url): latest.yml names the version and KahrabaLab-Setup.exe with its SHA-512.
 * A newer one downloads in the background; the person restarts now, or it installs when the
 * app quits. The installer's name is the same in every version, so every update downloads it
 * whole (a block map from the same name would be the new one's, not the installed one's).
 */
import { app, dialog, type BrowserWindow } from 'electron';
import electronUpdater from 'electron-updater';

const CHECK_EVERY_MS = 6 * 60 * 60_000;
const FIRST_CHECK_MS = 10_000;

export function startUpdates(options: { log: (line: string) => void; window: () => BrowserWindow | undefined }): void {
  // Running from the source (bun run start) there is nothing installed to update.
  if (!app.isPackaged) return;
  const { autoUpdater } = electronUpdater;
  const { log } = options;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.disableDifferentialDownload = true;
  // One line each: electron-updater's errors carry whole HTTP responses.
  const line = (message: unknown) => log(`update: ${String(message).split('\n')[0]}`);
  autoUpdater.logger = { info: line, warn: line, error: () => {}, debug: () => {} };

  let asked = false;
  autoUpdater.on('update-downloaded', (info) => {
    if (asked) return;
    asked = true;
    const owner = options.window();
    const box = {
      type: 'info' as const,
      title: 'KahrabaLab',
      message: `KahrabaLab ${info.version} is ready.`,
      detail: 'Restart now to use it, or keep working: it installs when you quit KahrabaLab.',
      buttons: ['Restart now', 'Later'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    };
    void (owner ? dialog.showMessageBox(owner, box) : dialog.showMessageBox(box)).then(({ response }) => {
      // Silent, then open the app again.
      if (response === 0) autoUpdater.quitAndInstall(true, true);
    });
  });

  const check = () => autoUpdater.checkForUpdates().catch((error: Error) => log(`update check failed: ${error.message.split('\n')[0]}`));
  setTimeout(check, FIRST_CHECK_MS);
  setInterval(check, CHECK_EVERY_MS);
}
