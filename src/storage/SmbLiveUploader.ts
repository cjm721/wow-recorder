import fs from 'fs';
import path from 'path';
import { Metadata } from 'main/types';
import { TransferThrottleControl } from './SmbRemoteClient';
import { IncrementalFmp4Indexer } from './Fmp4HlsIndexer';

const HEADER_CHECK_BYTES = 64 * 1024;
const IDLE_TAIL_POLL_MS = 400;
const CHUNK_SIZE_BYTES = 1024 * 1024;
const LIVE_MANIFEST_REFRESH_MS = 1200;
const MOOF_MARKER = Buffer.from('moof', 'ascii');

export type StartLiveUploadOptions = {
  sourcePath: string;
  targetDir: string;
  finalBaseName?: string;
  liveMetadata?: Metadata;
  onLivePublished?: () => void;
  onLiveAborted?: () => void;
  rateLimitMbps?: number;
  transferControl?: TransferThrottleControl;
};

export type FinalizeLiveUploadOptions = {
  sourcePath: string;
  finalBaseName: string;
  finalTargetDir?: string;
  rateLimitMbps?: number;
  progressCallback?: (progress: number) => void;
  metadata?: Metadata;
};

type LiveUploadSession = {
  key: string;
  sourcePath: string;
  targetDir: string;
  stableLiveBaseName?: string;
  mp4WritePath: string;
  m3u8Path?: string;
  jsonPath?: string;
  liveMetadata?: Metadata;
  onLivePublished?: () => void;
  onLiveAborted?: () => void;
  publishedLive: boolean;
  lastManifestWriteAt: number;
  configuredBps: number;
  dynamicMaxBps: number;
  finalizing: boolean;
  aborted: boolean;
  failed: boolean;
  completed: boolean;
  writtenBytes: number;
  finalTargetBytes: number;
  headerChunks: Buffer[];
  headerCollectedBytes: number;
  indexer: IncrementalFmp4Indexer;
  progressCallback?: (progress: number) => void;
  lastReportedPct: number;
  wakeResolver: (() => void) | null;
  wakeTimer: NodeJS.Timeout | null;
  pumpPromise: Promise<boolean>;
};

const findMoofOffset = (buf: Buffer): number => buf.indexOf(MOOF_MARKER);

const sleepInterruptible = (
  session: LiveUploadSession,
  ms: number,
): Promise<void> => {
  if (ms <= 0 || session.aborted) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    session.wakeResolver = () => {
      if (session.wakeTimer) {
        clearTimeout(session.wakeTimer);
        session.wakeTimer = null;
      }
      session.wakeResolver = null;
      resolve();
    };
    session.wakeTimer = setTimeout(() => {
      session.wakeTimer = null;
      session.wakeResolver = null;
      resolve();
    }, ms);
  });
};

const wakeSession = (session: LiveUploadSession) => {
  if (session.wakeResolver) {
    session.wakeResolver();
  }
};

const writeFileAtomic = async (
  targetPath: string,
  content: string,
): Promise<void> => {
  const partPath = `${targetPath}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.part`;
  try {
    await fs.promises.writeFile(partPath, content, 'utf-8');
    await fs.promises.rename(partPath, targetPath);
  } catch (err) {
    await fs.promises.unlink(partPath).catch(() => {});
    throw err;
  }
};

const renameWithRetry = async (src: string, dst: string): Promise<void> => {
  const retryable = new Set(['EPERM', 'EBUSY', 'EACCES']);
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await fs.promises.rename(src, dst);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (!code || !retryable.has(code) || attempt === 4) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
    }
  }
};

/**
 * Streams a growing fragmented MP4 recording to SMB while recording is active.
 * When `finalBaseName` is supplied, writes straight to a staged MP4 path
 * (typically inside `LIVE/`) along with an incrementally updated `EVENT`
 * `.m3u8` byte-range manifest and provisional `.json` sidecar (`live: true`),
 * then moves to the final destination directory and normal filename on
 * finalize while leaving a short-lived `.moved.json` redirect for active viewers.
 */
export default class SmbLiveUploader {
  private sessions = new Map<string, LiveUploadSession>();

  public hasSession(sourcePath: string): boolean {
    const key = path.normalize(sourcePath);
    const session = this.sessions.get(key);
    return Boolean(session && !session.aborted && !session.failed);
  }

  public startSession(options: StartLiveUploadOptions): boolean {
    const key = path.normalize(options.sourcePath);
    const existing = this.sessions.get(key);
    if (
      existing &&
      !existing.aborted &&
      !existing.failed &&
      !existing.completed
    ) {
      return false;
    }

    const stableLiveBaseName = options.finalBaseName;
    const mp4WritePath = stableLiveBaseName
      ? path.join(options.targetDir, stableLiveBaseName)
      : path.join(
          options.targetDir,
          `.live-${path.basename(options.sourcePath)}.${Date.now()}.part`,
        );

    const stem = stableLiveBaseName
      ? path.basename(stableLiveBaseName, '.mp4')
      : undefined;

    const configuredBps =
      options.rateLimitMbps && options.rateLimitMbps > 0
        ? options.rateLimitMbps * 1024 * 1024
        : 0;

    const session: LiveUploadSession = {
      key,
      sourcePath: options.sourcePath,
      targetDir: options.targetDir,
      stableLiveBaseName,
      mp4WritePath,
      m3u8Path: stem ? path.join(options.targetDir, `${stem}.m3u8`) : undefined,
      jsonPath: stem ? path.join(options.targetDir, `${stem}.json`) : undefined,
      liveMetadata: options.liveMetadata,
      onLivePublished: options.onLivePublished,
      onLiveAborted: options.onLiveAborted,
      publishedLive: false,
      lastManifestWriteAt: 0,
      configuredBps,
      dynamicMaxBps: Math.max(
        0,
        options.transferControl?.initialMaxBytesPerSec ?? 0,
      ),
      finalizing: false,
      aborted: false,
      failed: false,
      completed: false,
      writtenBytes: 0,
      finalTargetBytes: 0,
      headerChunks: [],
      headerCollectedBytes: 0,
      indexer: new IncrementalFmp4Indexer(),
      lastReportedPct: -1,
      wakeResolver: null,
      wakeTimer: null,
      pumpPromise: Promise.resolve(false),
    };

    this.sessions.set(key, session);
    session.pumpPromise = this.runPump(session, options.transferControl);
    return true;
  }

  public async finalizeSession(
    options: FinalizeLiveUploadOptions,
  ): Promise<boolean> {
    const key = path.normalize(options.sourcePath);
    const session = this.sessions.get(key);
    if (!session) {
      return false;
    }

    if (options.rateLimitMbps !== undefined) {
      session.configuredBps =
        options.rateLimitMbps > 0 ? options.rateLimitMbps * 1024 * 1024 : 0;
    }
    session.progressCallback = options.progressCallback;

    if (session.aborted || session.failed) {
      await session.pumpPromise.catch(() => false);
      this.sessions.delete(key);
      return false;
    }

    try {
      const stat = await fs.promises.stat(session.sourcePath);
      session.finalTargetBytes = stat.size;
    } catch {
      await this.abortSession(options.sourcePath);
      return false;
    }

    session.finalizing = true;
    wakeSession(session);

    const pumpOk = await session.pumpPromise.catch(() => false);
    this.sessions.delete(key);

    if (!pumpOk || session.aborted || session.failed) {
      await this.cleanupSessionFiles(session);
      return false;
    }

    const finalDir = options.finalTargetDir || session.targetDir;
    const baseName = options.finalBaseName;
    const finalMp4Path = path.join(finalDir, baseName);
    const stem = path.basename(baseName, '.mp4');
    const finalM3u8Path = path.join(finalDir, `${stem}.m3u8`);
    const finalJsonPath = path.join(finalDir, `${stem}.json`);
    const movedFromLive =
      session.publishedLive &&
      path.normalize(session.mp4WritePath) !== path.normalize(finalMp4Path);

    try {
      await fs.promises.mkdir(finalDir, { recursive: true });

      if (
        path.normalize(session.mp4WritePath) !== path.normalize(finalMp4Path)
      ) {
        await renameWithRetry(session.mp4WritePath, finalMp4Path);
      }

      let playlistWritten = false;
      try {
        session.indexer.finalizeTrailingSegment();
        const playlist = session.indexer.renderPlaylist(baseName, {
          playlistType: 'VOD',
          ended: true,
        });
        if (playlist) {
          await writeFileAtomic(finalM3u8Path, playlist);
          playlistWritten = true;
        }
      } catch (err) {
        console.warn(
          '[SmbLiveUploader] Failed writing final HLS manifest:',
          String(err),
        );
      }

      if (options.metadata) {
        const remoteMetadata: Metadata = {
          ...options.metadata,
          live: false,
          size: session.writtenBytes,
        };
        await writeFileAtomic(
          finalJsonPath,
          JSON.stringify(remoteMetadata, null, 2),
        );
      }

      if (movedFromLive) {
        if (
          session.m3u8Path &&
          path.normalize(session.m3u8Path) !== path.normalize(finalM3u8Path)
        ) {
          await fs.promises.unlink(session.m3u8Path).catch(() => {});
        }
        if (
          session.jsonPath &&
          path.normalize(session.jsonPath) !== path.normalize(finalJsonPath)
        ) {
          await fs.promises.unlink(session.jsonPath).catch(() => {});
        }

        const liveStem = path.basename(session.mp4WritePath, '.mp4');
        const shareRoot = path.dirname(session.targetDir);
        const toShareRel = (targetPath: string) =>
          path.relative(shareRoot, targetPath).replace(/\\/g, '/');
        const mp4RelPath = toShareRel(finalMp4Path);
        const m3u8RelPath = playlistWritten
          ? toShareRel(finalM3u8Path)
          : undefined;
        const redirectPayload =
          !mp4RelPath.startsWith('..') && !path.isAbsolute(mp4RelPath)
            ? {
                mp4RelPath,
                m3u8RelPath,
                createdAt: Date.now(),
              }
            : {
                mp4Path: finalMp4Path,
                m3u8Path: playlistWritten ? finalM3u8Path : undefined,
                createdAt: Date.now(),
              };

        const redirectPath = path.join(
          session.targetDir,
          `${liveStem}.moved.json`,
        );
        await writeFileAtomic(
          redirectPath,
          JSON.stringify(redirectPayload),
        ).catch((err) => {
          console.warn(
            '[SmbLiveUploader] Failed writing live redirect marker:',
            String(err),
          );
        });
      }

      session.progressCallback?.(100);
      session.completed = true;
      console.info(
        '[SmbLiveUploader] Finalized live SMB upload:',
        finalMp4Path,
        `(${session.writtenBytes} bytes)`,
      );
      return true;
    } catch (err) {
      console.warn(
        '[SmbLiveUploader] Failed finalizing live SMB upload, will fall back:',
        String(err),
      );
      await this.cleanupSessionFiles(session);
      await fs.promises.unlink(finalMp4Path).catch(() => {});
      await fs.promises.unlink(finalM3u8Path).catch(() => {});
      await fs.promises.unlink(finalJsonPath).catch(() => {});
      return false;
    }
  }

  public async abortSession(sourcePath: string): Promise<void> {
    const key = path.normalize(sourcePath);
    const session = this.sessions.get(key);
    if (!session) {
      return;
    }

    const wasPublished = session.publishedLive;
    session.aborted = true;
    wakeSession(session);
    await session.pumpPromise.catch(() => false);
    await this.cleanupSessionFiles(session);
    this.sessions.delete(key);
    if (wasPublished) {
      session.onLiveAborted?.();
    }
  }

  public async abortAll(): Promise<void> {
    const keys = Array.from(this.sessions.keys());
    await Promise.all(keys.map((key) => this.abortSession(key)));
  }

  private async cleanupSessionFiles(session: LiveUploadSession): Promise<void> {
    await fs.promises.unlink(session.mp4WritePath).catch(() => {});
    if (session.m3u8Path) {
      await fs.promises.unlink(session.m3u8Path).catch(() => {});
    }
    if (session.jsonPath) {
      await fs.promises.unlink(session.jsonPath).catch(() => {});
    }
  }

  private async runPump(
    session: LiveUploadSession,
    transferControl?: TransferThrottleControl,
  ): Promise<boolean> {
    let readHandle: fs.promises.FileHandle | null = null;
    let writeHandle: fs.promises.FileHandle | null = null;
    let unregister: (() => void) | undefined;

    try {
      await fs.promises.mkdir(session.targetDir, { recursive: true });
      readHandle = await fs.promises.open(session.sourcePath, 'r');
      writeHandle = await fs.promises.open(session.mp4WritePath, 'w');

      unregister = transferControl?.register?.((bps) => {
        const nextBps = Math.max(0, bps);
        const oldBps = session.dynamicMaxBps;
        session.dynamicMaxBps = nextBps;
        if (nextBps === 0 || (oldBps > 0 && nextBps > oldBps)) {
          wakeSession(session);
        }
      });

      const buf = Buffer.allocUnsafe(CHUNK_SIZE_BYTES);

      while (!session.aborted && !session.failed) {
        const stat = await readHandle.stat();

        if (stat.size < session.writtenBytes) {
          console.warn(
            '[SmbLiveUploader] Source file shrank during live upload:',
            session.sourcePath,
          );
          session.failed = true;
          break;
        }

        const available = stat.size - session.writtenBytes;
        if (available <= 0) {
          if (session.finalizing) {
            break;
          }
          await sleepInterruptible(session, IDLE_TAIL_POLL_MS);
          continue;
        }

        const activeBps = this.getActiveBps(session);
        const maxChunkForRate =
          activeBps > 0
            ? Math.min(
                CHUNK_SIZE_BYTES,
                Math.max(256 * 1024, Math.floor(activeBps / 4)),
              )
            : CHUNK_SIZE_BYTES;

        const bytesToRead = Math.min(available, maxChunkForRate);
        const chunkStart = Date.now();
        const { bytesRead } = await readHandle.read(
          buf,
          0,
          bytesToRead,
          session.writtenBytes,
        );

        if (bytesRead <= 0) {
          if (session.finalizing) {
            break;
          }
          await sleepInterruptible(session, IDLE_TAIL_POLL_MS);
          continue;
        }

        if (session.headerCollectedBytes < HEADER_CHECK_BYTES) {
          const take = Math.min(
            bytesRead,
            HEADER_CHECK_BYTES - session.headerCollectedBytes,
          );
          session.headerChunks.push(Buffer.from(buf.subarray(0, take)));
          session.headerCollectedBytes += take;
        }

        await writeHandle.write(buf, 0, bytesRead, session.writtenBytes);
        session.writtenBytes += bytesRead;

        await this.maybePublishLiveState(session, readHandle, writeHandle);

        if (session.finalizing && session.progressCallback) {
          const total = Math.max(
            session.finalTargetBytes,
            session.writtenBytes,
          );
          const pct =
            total > 0
              ? Math.min(99, Math.round((100 * session.writtenBytes) / total))
              : 99;
          if (pct !== session.lastReportedPct) {
            session.progressCallback(pct);
            session.lastReportedPct = pct;
          }
        }

        if (activeBps > 0) {
          const expectedMs = (bytesRead / activeBps) * 1000;
          const elapsedMs = Date.now() - chunkStart;
          if (expectedMs > elapsedMs) {
            await sleepInterruptible(session, expectedMs - elapsedMs);
          }
        }
      }

      if (session.aborted || session.failed || session.writtenBytes === 0) {
        return false;
      }

      const headerOk = await this.verifyAndPatchHeader(
        session,
        readHandle,
        writeHandle,
      );
      if (!headerOk) {
        session.failed = true;
        return false;
      }

      await session.indexer.scanUntil(readHandle, session.writtenBytes);

      return true;
    } catch (err) {
      console.warn(
        '[SmbLiveUploader] Live SMB upload interrupted, will fall back:',
        String(err),
      );
      session.failed = true;
      return false;
    } finally {
      unregister?.();
      if (readHandle) {
        await readHandle.close().catch(() => {});
      }
      if (writeHandle) {
        await writeHandle.close().catch(() => {});
      }
      if (session.aborted || session.failed) {
        await this.cleanupSessionFiles(session);
      }
    }
  }

  private async maybePublishLiveState(
    session: LiveUploadSession,
    readHandle: fs.promises.FileHandle,
    writeHandle: fs.promises.FileHandle,
  ): Promise<void> {
    if (
      session.finalizing ||
      !session.stableLiveBaseName ||
      !session.m3u8Path
    ) {
      return;
    }

    const added = await session.indexer.scanUntil(
      readHandle,
      session.writtenBytes,
    );
    if (session.indexer.getSegmentCount() < 1) {
      return;
    }

    const now = Date.now();
    const shouldWriteManifest =
      !session.publishedLive ||
      (added && now - session.lastManifestWriteAt >= LIVE_MANIFEST_REFRESH_MS);

    if (!shouldWriteManifest) {
      return;
    }

    const playlist = session.indexer.renderPlaylist(
      session.stableLiveBaseName,
      {
        playlistType: 'EVENT',
        ended: false,
      },
    );
    if (!playlist) {
      return;
    }

    try {
      await writeHandle.datasync().catch(() => {});
      await writeFileAtomic(session.m3u8Path, playlist);
      session.lastManifestWriteAt = now;

      if (!session.publishedLive && session.liveMetadata && session.jsonPath) {
        const provisional: Metadata = {
          ...session.liveMetadata,
          live: true,
          size: session.writtenBytes,
        };
        await writeFileAtomic(
          session.jsonPath,
          JSON.stringify(provisional, null, 2),
        );
        session.publishedLive = true;
        console.info(
          '[SmbLiveUploader] Published live SMB stream:',
          session.m3u8Path,
        );
        session.onLivePublished?.();
      }
    } catch (err) {
      console.warn(
        '[SmbLiveUploader] Live manifest/metadata update failed:',
        String(err),
      );
    }
  }

  private getActiveBps(session: LiveUploadSession): number {
    const { configuredBps, dynamicMaxBps } = session;
    if (configuredBps > 0 && dynamicMaxBps > 0) {
      return Math.min(configuredBps, dynamicMaxBps);
    }
    return configuredBps || dynamicMaxBps;
  }

  private async verifyAndPatchHeader(
    session: LiveUploadSession,
    readHandle: fs.promises.FileHandle,
    writeHandle: fs.promises.FileHandle,
  ): Promise<boolean> {
    if (session.headerCollectedBytes === 0) {
      return false;
    }

    const initialHeader = Buffer.concat(session.headerChunks);
    const latestHeader = Buffer.allocUnsafe(initialHeader.length);
    const { bytesRead } = await readHandle.read(
      latestHeader,
      0,
      initialHeader.length,
      0,
    );

    if (bytesRead !== initialHeader.length) {
      return false;
    }

    if (Buffer.compare(initialHeader, latestHeader) === 0) {
      return true;
    }

    const oldMoof = findMoofOffset(initialHeader);
    const newMoof = findMoofOffset(latestHeader);

    if (oldMoof !== newMoof) {
      console.warn(
        '[SmbLiveUploader] MP4 moof offset changed on stop, falling back to full upload',
      );
      return false;
    }

    await writeHandle.write(latestHeader, 0, latestHeader.length, 0);
    return true;
  }
}
