import { BrowserWindow, ipcMain } from 'electron';
import { autoUpdater } from 'electron-updater';
import { ManualUpdateCheckResult } from './types';

const customConsoleLogger = {
  log: (...args: string[]) => console.log('[AutoUpdater]', ...args),
  // Debug logging is too verbose for production.
  // debug: (...args: string[]) => console.debug('[AutoUpdater]', ...args),
  info: (...args: string[]) => console.info('[AutoUpdater]', ...args),
  warn: (...args: string[]) => console.warn('[AutoUpdater]', ...args),
  error: (...args: string[]) => console.error('[AutoUpdater]', ...args),
};

export default class AppUpdater {
  private window: BrowserWindow;

  private updateDownloaded = false;

  private checkInProgress = false;

  constructor(window: BrowserWindow) {
    this.window = window;
    autoUpdater.logger = customConsoleLogger;

    // Don't auto-install on quit. This would force users to update which
    // isn't friendly.
    autoUpdater.autoInstallOnAppQuit = false;

    // If we find a new version on GitHub, inform the frontend.
    autoUpdater.on('update-downloaded', () => {
      this.updateDownloaded = true;
      this.window.webContents.send('updateAvailable');
    });

    // If the user accepted the update on the frontend, actually
    // do it.
    ipcMain.on('doAppUpdate', () => {
      console.info('[AutoUpdater] User triggered auto-update');
      autoUpdater.quitAndInstall();
    });

    ipcMain.handle('checkForUpdates', () => this.checkForUpdatesManual());

    this.periodicallyCheckUpdate();
  }

  private async checkForUpdatesManual(): Promise<ManualUpdateCheckResult> {
    if (this.updateDownloaded) {
      this.window.webContents.send('updateAvailable');
      return { status: 'ready' };
    }

    if (this.checkInProgress) {
      return { status: 'checking' };
    }

    this.checkInProgress = true;
    console.info('[AutoUpdater] Manual update check triggered');

    try {
      const result = await autoUpdater.checkForUpdates();

      if (!result) {
        return { status: 'unavailable' };
      }

      if (result.isUpdateAvailable) {
        return {
          status: 'update-available',
          version: result.updateInfo.version,
        };
      }

      return {
        status: 'up-to-date',
        version: result.updateInfo.version,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[AutoUpdater] Manual update check failed:', message);
      return { status: 'error', message };
    } finally {
      this.checkInProgress = false;
    }
  }

  private periodicallyCheckUpdate() {
    // Check GitHub to see if any new versions are available.
    autoUpdater.checkForUpdates().catch((err) => {
      console.warn('[AutoUpdater] Scheduled update check failed:', String(err));
    });

    // Schedule the next check.
    setTimeout(
      () => {
        this.periodicallyCheckUpdate();
      },
      1000 * 60 * 60 * 24, // Check every 24 hours.
    );
  }
}
