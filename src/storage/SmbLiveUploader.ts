import fs from 'fs';
import path from 'path';
import { Metadata } from 'main/types';
import { TransferThrottleControl } from './SmbRemoteClient';

const HEADER_CHECK_BYTES = 64 * 1024;
const IDLE_TAIL_POLL_MS = 400;
const CHUNK_SIZE_BYTES = 1024 * 1024;
const MOOF_MARKER = Buffer.from('moof', 'ascii');

export type StartLiveUploadOptions = {
  sourcePath: string;
  targetDir: string;
  rateLimitMbps?: number;
  transferControl?: TransferThrottleControl;
};

export type FinalizeLiveUploadOptions = {
  sourcePath: string;
  finalBaseName: string;
  rateLimitMbps?: number;
  progressCallback?: (progress: number) => void;
  metadata?: Metadata;
};

type LiveUploadSession = {
  key: string;
  sourcePath: string;
  targetDir: string;
  partMp4Path: string;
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

/**
 * Streams a growing fragmented MP4 recording to an SMB `.part` file while
 * combat/recording is active, then verifies the header, flushes any trailing
 * bytes, atomically renames to the final MP4, and writes the JSON sidecar.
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

    const partMp4Path = path.join(
      options.targetDir,
      `.live-${path.basename(options.sourcePath)}.${Date.now()}.part`,
    );

    const configuredBps =
      options.rateLimitMbps && options.rateLimitMbps > 0
        ? options.rateLimitMbps * 1024 * 1024
        : 0;

    const session: LiveUploadSession = {
      key,
      sourcePath: options.sourcePath,
      targetDir: options.targetDir,
      partMp4Path,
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
      await fs.promises.unlink(session.partMp4Path).catch(() => {});
      return false;
    }

    const finalMp4Path = path.join(session.targetDir, options.finalBaseName);

    try {
      await fs.promises.rename(session.partMp4Path, finalMp4Path);

      if (options.metadata) {
        const remoteMetadata: Metadata = {
          ...options.metadata,
          size: session.writtenBytes,
        };
        const jsonPath = path.join(
          session.targetDir,
          `${path.basename(options.finalBaseName, '.mp4')}.json`,
        );
        const partJsonPath = `${jsonPath}.${Date.now()}.part`;
        await fs.promises.writeFile(
          partJsonPath,
          JSON.stringify(remoteMetadata, null, 2),
          'utf-8',
        );
        await fs.promises.rename(partJsonPath, jsonPath);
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
      await fs.promises.unlink(session.partMp4Path).catch(() => {});
      return false;
    }
  }

  public async abortSession(sourcePath: string): Promise<void> {
    const key = path.normalize(sourcePath);
    const session = this.sessions.get(key);
    if (!session) {
      return;
    }

    session.aborted = true;
    wakeSession(session);
    await session.pumpPromise.catch(() => false);
    await fs.promises.unlink(session.partMp4Path).catch(() => {});
    this.sessions.delete(key);
  }

  public async abortAll(): Promise<void> {
    const keys = Array.from(this.sessions.keys());
    await Promise.all(keys.map((key) => this.abortSession(key)));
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
      writeHandle = await fs.promises.open(session.partMp4Path, 'w');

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
        await fs.promises.unlink(session.partMp4Path).catch(() => {});
      }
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
