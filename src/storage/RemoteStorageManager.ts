import { clipboard, ipcMain } from 'electron';
import {
  CloudProvider,
  Metadata,
  RendererVideo,
  UploadQueueItem,
  VideoAction,
} from 'main/types';
import VideoProcessQueue from 'main/VideoProcessQueue';
import { getCloudConfig } from 'utils/configUtils';
import CloudClient from './CloudClient';
import { getSharedViewCache } from './RemoteViewCache';
import RemoteStorageProvider from './RemoteStorageProvider';
import SmbRemoteClient from './SmbRemoteClient';

/**
 * Coordinates the active mutually-exclusive remote storage provider
 * (`wcr` | `smb` | `s3` future) and owns the shared remote IPC listeners.
 */
export default class RemoteStorageManager {
  private static instance: RemoteStorageManager;

  public static getInstance(): RemoteStorageManager {
    if (!this.instance) {
      this.instance = new this();
    }
    return this.instance;
  }

  private activeProvider: CloudProvider;
  private activeClient: RemoteStorageProvider;
  private recordingActive = false;
  private reconfigureQueue: Promise<void> = Promise.resolve();

  private constructor() {
    console.info('[RemoteStorageManager] Initializing remote storage manager');
    const cfg = getCloudConfig();
    this.activeProvider = cfg.cloudProvider;
    this.activeClient = this.resolveClient(this.activeProvider);
    this.setupListeners();
    this.reconfigureQueue = this.activeClient.configure();
  }

  private resolveClient(provider: CloudProvider): RemoteStorageProvider {
    if (provider === 'smb') {
      return SmbRemoteClient.getInstance();
    }

    // S3 support is planned for Phase 2; fall back cleanly to CloudClient if unset.
    return CloudClient.getInstance();
  }

  public getActiveClient(): RemoteStorageProvider {
    return this.activeClient;
  }

  public getActiveProvider(): CloudProvider {
    return this.activeProvider;
  }

  public setRecordingActive(active: boolean): void {
    this.recordingActive = active;
    this.activeClient.setRecordingActive?.(active);
    VideoProcessQueue.getInstance().setRecordingActive(active);
  }

  public isLiveUploadEnabled(): boolean {
    return this.activeClient.isLiveUploadEnabled?.() ?? false;
  }

  public async startLiveUpload(
    sourcePath: string,
    metadata?: Partial<Metadata>,
    rate = -1,
    finalBaseName?: string,
  ): Promise<boolean> {
    if (!this.activeClient.startLiveUpload) {
      return false;
    }
    return this.activeClient.startLiveUpload(
      sourcePath,
      metadata,
      rate,
      finalBaseName,
    );
  }

  public async finalizeLiveUpload(
    sourcePath: string,
    finalBaseName: string,
    rate = -1,
    progressCallback?: (progress: number) => void,
    metadata?: Metadata,
  ): Promise<boolean> {
    if (!this.activeClient.finalizeLiveUpload) {
      return false;
    }
    return this.activeClient.finalizeLiveUpload(
      sourcePath,
      finalBaseName,
      rate,
      progressCallback,
      metadata,
    );
  }

  public async abortLiveUpload(sourcePath?: string): Promise<void> {
    await this.activeClient.abortLiveUpload?.(sourcePath);
  }

  public reconfigure(): Promise<void> {
    this.reconfigureQueue = this.reconfigureQueue
      .catch(() => {})
      .then(async () => {
        const cfg = getCloudConfig();
        const nextProvider = cfg.cloudProvider;

        if (nextProvider !== this.activeProvider) {
          console.info(
            '[RemoteStorageManager] Switching provider from',
            this.activeProvider,
            'to',
            nextProvider,
          );
          this.activeClient.dispose();
          this.activeProvider = nextProvider;
          this.activeClient = this.resolveClient(nextProvider);
          this.activeClient.setRecordingActive?.(this.recordingActive);
        }

        await this.activeClient.configure();
        this.activeClient.setRecordingActive?.(this.recordingActive);
        VideoProcessQueue.getInstance().notifyUploadConfigChanged();
      });

    return this.reconfigureQueue;
  }

  public async waitForReady(): Promise<void> {
    await this.reconfigureQueue.catch(() => {});
  }

  private setupListeners(): void {
    ipcMain.on('reconfigureCloud', async () => {
      console.info('[RemoteStorageManager] Reconfiguring remote storage');
      await this.reconfigure();
    });

    ipcMain.handle('getShareableLink', async (_event, args) => {
      if (this.activeProvider !== 'wcr') {
        throw new Error('Shareable links are only supported on WCR Cloud');
      }
      const videoName = args[0] as string;
      const shareable =
        await CloudClient.getInstance().getShareableLink(videoName);
      clipboard.writeText(shareable);
    });

    ipcMain.handle('videoActionCloud', async (_event, args) => {
      const action = args[0] as VideoAction;
      const videos = (args[1] as RendererVideo[]).filter((v) => v.cloud);
      const getId = (v: RendererVideo) =>
        this.activeProvider === 'wcr'
          ? v.videoName
          : v.remoteKey || v.videoName;
      const identifiers = videos.map(getId);

      if (videos.length === 0) {
        return [];
      }

      if (!(await this.activeClient.ready())) {
        console.error('[RemoteStorageManager] Failed to process video action', {
          action: action.type,
          identifiers,
          error: 'Remote storage client is not ready',
        });
        return [];
      }

      try {
        let successfulIds: string[];

        if (action.type === 'protect') {
          successfulIds = await this.activeClient.protectVideos(
            identifiers,
            action.value,
          );
        } else if (action.type === 'tag') {
          successfulIds = await this.activeClient.tagVideos(
            identifiers,
            action.value,
          );
        } else if (action.type === 'delete') {
          successfulIds = await this.activeClient.deleteVideos(identifiers);
        } else {
          console.error('[RemoteStorageManager] Unsupported video action');
          return [];
        }

        const successful = new Set(successfulIds);
        return videos
          .filter((video) => successful.has(getId(video)))
          .map((video) => video.uniqueId);
      } catch (error) {
        console.error('[RemoteStorageManager] Failed to process video action', {
          action: action.type,
          identifiers,
          error: String(error),
        });
        return [];
      }
    });

    ipcMain.on('videoButtonCloud', async (_event, args) => {
      const client = this.activeClient;
      const ready = await client.ready();
      const action = args[0] as string;

      if (!ready) {
        console.warn('[RemoteStorageManager] Cannot process event', action);
        return;
      }

      if (action === 'download') {
        const video = args[1] as RendererVideo;
        VideoProcessQueue.getInstance().queueDownload(video);
      }

      if (action === 'upload') {
        const src = args[1] as string;
        const item: UploadQueueItem = { path: src };
        VideoProcessQueue.getInstance().queueUpload(item);
      }
    });

    ipcMain.handle('resolveRemotePlaybackSource', async (_event, video) => {
      const rv = video as RendererVideo;
      if (!rv || !rv.cloud) {
        return rv?.videoSource || '';
      }
      return this.activeClient.resolvePlaybackSource(rv);
    });

    ipcMain.handle('testSmbConnection', async (_event, targetPath) => {
      return SmbRemoteClient.getInstance().testConnection(
        String(targetPath || ''),
      );
    });

    ipcMain.handle('getRemoteCacheUsage', async () => {
      return getSharedViewCache().getUsage();
    });

    ipcMain.handle('clearRemoteCache', async () => {
      await getSharedViewCache().clearCache();
    });

    ipcMain.handle('refreshRemoteVideos', async () => {
      await this.activeClient.refreshVideos();
    });
  }
}
