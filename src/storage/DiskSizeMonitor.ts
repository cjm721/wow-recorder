import {
  DeleteAllUploadedResult,
  FileInfo,
  FileSortDirection,
  StorageScanResult,
} from '../main/types';
import ConfigService from '../config/ConfigService';
import {
  deleteVideoDisk,
  getMetadataForVideo,
  getSortedVideos,
} from '../main/util';
import DiskClient from './DiskClient';
import RemoteStorageManager from './RemoteStorageManager';
import { UploadedVideoMatcher } from './RemoteStorageProvider';

export default class DiskSizeMonitor {
  private cfg = ConfigService.getInstance();

  /**
   * Automatically enforce the configured local disk storage limit when
   * `storageLimit` ("Automatically Delete Oldest") is enabled.
   */
  public async run(uploadedMatcherOverride?: UploadedVideoMatcher | null) {
    await this.executeSizeCleanup(true, uploadedMatcherOverride);
  }

  /**
   * Manually run a disk storage deletion scan against `maxStorage`, respecting
   * `storageLimitUploadedOnly` if selected even when automatic cleanup is off.
   */
  public async runManualScan(
    uploadedMatcherOverride?: UploadedVideoMatcher | null,
  ): Promise<StorageScanResult> {
    return this.executeSizeCleanup(false, uploadedMatcherOverride);
  }

  private async executeSizeCleanup(
    enforceLimitToggle: boolean,
    uploadedMatcherOverride?: UploadedVideoMatcher | null,
  ): Promise<StorageScanResult> {
    const storageDir = this.cfg.get<string>('storagePath');
    const maxStorageGB = this.cfg.get<number>('maxStorage');
    const storageLimit = this.cfg.get<boolean>('storageLimit');
    const uploadedOnly = this.cfg.get<boolean>('storageLimitUploadedOnly');

    if ((enforceLimitToggle && !storageLimit) || maxStorageGB <= 0) {
      console.info('[DiskSizeMonitor] No storage limit set, doing nothing');
      return {
        ok: false,
        deletedCount: 0,
        freedBytes: 0,
        reason: 'no-limit',
      };
    }

    console.info(
      '[DiskSizeMonitor] Running, size limit is',
      maxStorageGB,
      'GB',
    );

    const files = await getSortedVideos(
      storageDir,
      FileSortDirection.OldestFirst,
    );

    const maxStorageBytes = maxStorageGB * 1024 ** 3;
    const usage = this.usageFromFiles(files);
    const bytesToFree = usage - maxStorageBytes * 0.95; // Remain slightly under the threshold.

    if (bytesToFree <= 0) {
      console.info('[DiskSizeMonitor] Under the limit, nothing to do');
      return {
        ok: true,
        deletedCount: 0,
        freedBytes: 0,
        reason: 'under-limit',
      };
    }

    let uploadedMatcher: UploadedVideoMatcher | null = null;
    if (uploadedOnly) {
      uploadedMatcher = await this.resolveUploadedMatcher(
        uploadedMatcherOverride,
      );

      if (!uploadedMatcher) {
        console.info(
          '[DiskSizeMonitor] Cloud provider unavailable; skipping cleanup because Only Delete Uploaded is enabled',
        );
        return {
          ok: false,
          deletedCount: 0,
          freedBytes: 0,
          reason: 'unavailable',
        };
      }
    }

    const toDelete = await this.collectDeletableFiles(
      files,
      uploadedMatcher,
      bytesToFree,
    );

    console.info(`[DiskSizeMonitor] Deleting ${toDelete.length} old video(s)`);
    const { deletedCount, freedBytes } =
      await this.deleteCollectedFiles(toDelete);

    return {
      ok: true,
      deletedCount,
      freedBytes,
    };
  }

  /**
   * Delete all unprotected local videos that are confirmed uploaded to the
   * active cloud/remote provider, ignoring `storageLimit` and `maxStorage`.
   */
  public async deleteAllUploaded(
    uploadedMatcherOverride?: UploadedVideoMatcher | null,
  ): Promise<DeleteAllUploadedResult> {
    const uploadedMatcher = await this.resolveUploadedMatcher(
      uploadedMatcherOverride,
    );

    if (!uploadedMatcher) {
      console.info(
        '[DiskSizeMonitor] Cloud provider unavailable; skipping Delete All Uploaded',
      );
      return {
        ok: false,
        deletedCount: 0,
        freedBytes: 0,
        reason: 'unavailable',
      };
    }

    const storageDir = this.cfg.get<string>('storagePath');
    const files = await getSortedVideos(
      storageDir,
      FileSortDirection.OldestFirst,
    );

    const toDelete = await this.collectDeletableFiles(files, uploadedMatcher);

    console.info(
      `[DiskSizeMonitor] Deleting ${toDelete.length} uploaded local video(s)`,
    );

    const { deletedCount, freedBytes } =
      await this.deleteCollectedFiles(toDelete);

    return {
      ok: true,
      deletedCount,
      freedBytes,
    };
  }

  private async resolveUploadedMatcher(
    uploadedMatcherOverride?: UploadedVideoMatcher | null,
  ): Promise<UploadedVideoMatcher | null> {
    if (uploadedMatcherOverride !== undefined) {
      return uploadedMatcherOverride;
    }

    const manager = RemoteStorageManager.getInstance();
    await manager.waitForReady();
    const client = manager.getActiveClient();
    return client.getUploadedMatcher ? client.getUploadedMatcher() : null;
  }

  private async collectDeletableFiles(
    files: Array<FileInfo>,
    uploadedMatcher: UploadedVideoMatcher | null,
    bytesToFree?: number,
  ): Promise<Array<FileInfo>> {
    let bytesFreed = 0;
    const toDelete: Array<FileInfo> = [];

    for (let i = 0; i < files.length; i++) {
      const file = files[i];

      try {
        const metadata = await getMetadataForVideo(file.name);
        const isProtected = Boolean(metadata.protected);

        if (isProtected) {
          continue;
        }

        if (uploadedMatcher && !uploadedMatcher(file.name, metadata)) {
          continue;
        }

        toDelete.push(file);
        bytesFreed += file.size;
      } catch (err) {
        console.error(
          '[DiskSizeMonitor] Failed to get metadata for',
          file.name,
          err,
        );
      }

      if (bytesToFree !== undefined && bytesFreed >= bytesToFree) {
        break;
      }
    }

    return toDelete;
  }

  private async deleteCollectedFiles(toDelete: Array<FileInfo>) {
    let deletedCount = 0;
    let freedBytes = 0;

    for (let i = 0; i < toDelete.length; i++) {
      const file = toDelete[i];

      try {
        const deleted = await deleteVideoDisk(file.name);
        if (deleted !== false) {
          deletedCount += 1;
          freedBytes += file.size;
        }
      } catch (err) {
        console.error('[DiskSizeMonitor] Failed to delete', file.name, err);
      }
    }

    if (deletedCount > 0) {
      DiskClient.getInstance().refreshStatus();
      DiskClient.getInstance().refreshVideos();
    }

    return { deletedCount, freedBytes };
  }

  public async usage() {
    const storageDir = this.cfg.get<string>('storagePath');
    const files = await getSortedVideos(storageDir);
    return this.usageFromFiles(files);
  }

  private usageFromFiles(files: Array<FileInfo>) {
    return files.map((file) => file.size).reduce((acc, num) => acc + num, 0);
  }
}
