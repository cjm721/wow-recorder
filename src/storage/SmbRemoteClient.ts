import { ChildProcess, execFile, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { app, powerMonitor } from 'electron';
import { CloudStatus, Metadata, RendererVideo } from 'main/types';
import { convertKoreanVideoCategory } from 'main/util';
import { send } from 'main/main';
import { getCloudConfig } from 'utils/configUtils';
import RemoteStorageProvider, {
  UploadedVideoMatcher,
} from './RemoteStorageProvider';
import RemoteMetadataCache from './RemoteMetadataCache';
import { getSharedViewCache } from './RemoteViewCache';
import SmbLiveUploader from './SmbLiveUploader';
import { populateManualFileOwners } from './fileOwner';

type SmbDiscoveredEntry = {
  remoteKey: string;
  mp4Path: string;
  jsonPath: string;
  m3u8Path?: string;
  mp4Size: number;
  mp4MtimeMs: number;
  jsonVersion: string;
};

const IGNORED_NAMES = new Set([
  '@eaDir',
  '#recycle',
  '.temp',
  'desktop.ini',
  'Thumbs.db',
  '.DS_Store',
]);

const LIVE_STAGE_DIR = 'LIVE';
const MOVED_MARKER_TTL_MS = 15 * 60 * 1000;

const isIgnoredEntry = (name: string) =>
  IGNORED_NAMES.has(name) ||
  name.startsWith('.Trash') ||
  name.startsWith('.wcr-probe-') ||
  name.endsWith('.part') ||
  name.endsWith('.moved.json');

const DOTNET_WATCHER_PS = `
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
$watchPath = $env:WCR_WATCH_PATH
$parentPid = [int]$env:WCR_PARENT_PID
$w = New-Object System.IO.FileSystemWatcher $watchPath
$w.IncludeSubdirectories = $true
$w.InternalBufferSize = 65536
$w.NotifyFilter = [System.IO.NotifyFilters]'FileName,DirectoryName,LastWrite,Size'
foreach ($evtName in @('Created','Changed','Deleted','Renamed')) {
  Register-ObjectEvent $w $evtName -SourceIdentifier "Wcr$evtName" | Out-Null
}
Register-ObjectEvent $w Error -SourceIdentifier 'WcrError' | Out-Null
$w.EnableRaisingEvents = $true
[Console]::Out.WriteLine('READY')
[Console]::Out.Flush()
try {
  while ($true) {
    $ev = Wait-Event -Timeout 2
    if ($ev) {
      if ($ev.SourceIdentifier -eq 'WcrError') {
        $ex = $ev.SourceEventArgs.GetException()
        Remove-Event -EventIdentifier $ev.EventIdentifier
        if ($ex -is [System.IO.InternalBufferOverflowException]) {
          [Console]::Out.WriteLine('EVT:')
          [Console]::Out.Flush()
          continue
        }
        [Console]::Error.WriteLine($ex.Message)
        exit 1
      }
      $name = $ev.SourceEventArgs.Name
      Remove-Event -EventIdentifier $ev.EventIdentifier
      if ($name) {
        [Console]::Out.WriteLine("EVT:$name")
        [Console]::Out.Flush()
      }
      continue
    }
    if ($parentPid -gt 0 -and -not (Get-Process -Id $parentPid -ErrorAction SilentlyContinue)) {
      break
    }
  }
} finally {
  foreach ($id in @('WcrCreated','WcrChanged','WcrDeleted','WcrRenamed','WcrError')) {
    Unregister-Event -SourceIdentifier $id -ErrorAction SilentlyContinue
  }
  $w.Dispose()
}
`;

const DOTNET_WATCHER_ENCODED = Buffer.from(
  DOTNET_WATCHER_PS,
  'utf16le',
).toString('base64');

const sanitizePathSegment = (value: string) =>
  value.replace(/[<>:"/\\|?*]/g, '_').trim() || 'unknown';

export type TransferThrottleControl = {
  initialMaxBytesPerSec?: number;
  register?: (setRateBytesPerSec: (bytesPerSec: number) => void) => () => void;
};

const copyFileExWindows = async (
  src: string,
  dest: string,
  progressCallback: (progress: number) => void,
  transferControl?: TransferThrottleControl,
): Promise<boolean> => {
  if (process.platform !== 'win32') {
    return false;
  }

  const ps = `
$ProgressPreference = 'SilentlyContinue'
try {
  Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;

public static class WcrWinCopy {
  public delegate int CopyProgressRoutine(
    long TotalFileSize, long TotalBytesTransferred,
    long StreamSize, long StreamBytesTransferred,
    uint dwStreamNumber, uint dwCallbackReason,
    IntPtr hSourceFile, IntPtr hDestinationFile, IntPtr lpData);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CopyFileEx(
    string lpExistingFileName, string lpNewFileName,
    CopyProgressRoutine lpProgressRoutine, IntPtr lpData,
    ref bool pbCancel, uint dwCopyFlags);

  [DllImport("ntdll.dll")]
  private static extern int NtSetInformationProcess(
    IntPtr hProcess, int processInformationClass,
    ref int processInformation, int processInformationLength);

  private static void SetLowPriority() {
    try {
      Process.GetCurrentProcess().PriorityClass = ProcessPriorityClass.BelowNormal;
      int ioPrio = 1; // IoPriorityLow
      NtSetInformationProcess(Process.GetCurrentProcess().Handle, 33, ref ioPrio, sizeof(int));
    } catch {}
  }

  public static void Copy(string src, string dst, long initialRateBps) {
    SetLowPriority();
    bool cancel = false;
    int lastPct = -1;
    long targetBps = initialRateBps < 0 ? -1 : (initialRateBps > 0 ? initialRateBps : 0);
    var rateChanged = new ManualResetEventSlim(false);
    var cts = new CancellationTokenSource();

    Task.Run(() => {
      try {
        string line;
        while (!cts.IsCancellationRequested && (line = Console.In.ReadLine()) != null) {
          if (line.StartsWith("RATE:")) {
            long parsed;
            if (long.TryParse(line.Substring(5), out parsed)) {
              Interlocked.Exchange(ref targetBps, parsed < 0 ? -1 : (parsed > 0 ? parsed : 0));
              rateChanged.Set();
            }
          }
        }
      } catch {}
    });

    var sw = Stopwatch.StartNew();
    long windowStartTicks = 0;
    long windowStartBytes = 0;

    CopyProgressRoutine cb = (total, transferred, ss, st, sn, reason, hs, hd, data) => {
      int pct = total > 0 ? (int)Math.Min(100, (transferred * 100L) / total) : 100;
      if (pct != lastPct) {
        Console.WriteLine("PCT:" + pct);
        lastPct = pct;
      }

      long rate = Interlocked.Read(ref targetBps);
      while (rate < 0 && !cts.IsCancellationRequested) {
        rateChanged.Reset();
        rate = Interlocked.Read(ref targetBps);
        if (rate >= 0) break;
        rateChanged.Wait(250);
        windowStartTicks = 0;
        windowStartBytes = transferred;
      }
      if (rate <= 0) {
        windowStartTicks = 0;
        windowStartBytes = transferred;
        return 0;
      }

      long nowTicks = sw.ElapsedTicks;
      if (windowStartTicks == 0) {
        windowStartTicks = nowTicks;
        windowStartBytes = transferred;
        return 0;
      }

      long deltaBytes = transferred - windowStartBytes;
      double expectedSec = deltaBytes > 0 ? (double)deltaBytes / rate : 0.0;
      double actualSec = (double)(nowTicks - windowStartTicks) / Stopwatch.Frequency;
      double sleepSec = expectedSec - actualSec;

      while (sleepSec > 0.002) {
        int sliceMs = (int)Math.Min(250, Math.Ceiling(sleepSec * 1000.0));
        rateChanged.Reset();
        rate = Interlocked.Read(ref targetBps);
        if (rate <= 0) {
          windowStartTicks = 0;
          windowStartBytes = transferred;
          return 0;
        }
        if (rateChanged.Wait(sliceMs)) {
          windowStartTicks = sw.ElapsedTicks;
          windowStartBytes = transferred;
          return 0;
        }
        nowTicks = sw.ElapsedTicks;
        actualSec = (double)(nowTicks - windowStartTicks) / Stopwatch.Frequency;
        expectedSec = deltaBytes > 0 ? (double)deltaBytes / rate : 0.0;
        sleepSec = expectedSec - actualSec;
      }

      if (actualSec > expectedSec + 0.5) {
        windowStartTicks = sw.ElapsedTicks;
        windowStartBytes = transferred;
      }

      return 0;
    };

    Console.WriteLine("COPY_START");
    try {
      if (!CopyFileEx(src, dst, cb, IntPtr.Zero, ref cancel, 0)) {
        int err = Marshal.GetLastWin32Error();
        GC.KeepAlive(cb);
        throw new Win32Exception(err);
      }
      GC.KeepAlive(cb);
    } finally {
      cts.Cancel();
      rateChanged.Set();
      rateChanged.Dispose();
    }
    if (lastPct < 100) {
      Console.WriteLine("PCT:100");
    }
  }
}
"@
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 2
}
try {
  [long]$initRate = 0
  [void][long]::TryParse($env:WCR_COPY_RATE_BPS, [ref]$initRate)
  [WcrWinCopy]::Copy($env:WCR_COPY_SRC, $env:WCR_COPY_DST, $initRate)
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 3
}
`;

  const encoded = Buffer.from(ps, 'utf16le').toString('base64');
  const rawInitialBps = transferControl?.initialMaxBytesPerSec ?? 0;
  const initialBps =
    rawInitialBps < 0 ? -1 : Math.max(0, Math.floor(rawInitialBps));

  return new Promise<boolean>((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-NoLogo',
        '-ExecutionPolicy',
        'Bypass',
        '-EncodedCommand',
        encoded,
      ],
      {
        env: {
          ...process.env,
          WCR_COPY_SRC: src,
          WCR_COPY_DST: dest,
          WCR_COPY_RATE_BPS: String(initialBps),
        },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );

    let copyStarted = false;
    let stdoutBuf = '';
    let stderrBuf = '';

    child.stdin?.on('error', () => {
      // Ignore write errors if the helper exits mid-update.
    });

    const unregister = transferControl?.register?.((bps) => {
      if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
        const clamped = bps < 0 ? -1 : Math.max(0, Math.floor(bps));
        child.stdin.write(`RATE:${clamped}\n`);
      }
    });

    const cleanup = () => {
      unregister?.();
      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.end();
        }
      } catch {
        // Ignore close errors.
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() || '';
      for (const line of lines) {
        if (line === 'COPY_START') {
          copyStarted = true;
        } else if (line.startsWith('PCT:')) {
          const pct = Number(line.slice(4));
          if (!Number.isNaN(pct)) {
            progressCallback(pct);
          }
        }
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });

    child.on('error', () => {
      cleanup();
      // Spawn error: fall back cleanly to chunked copy.
      resolve(false);
    });

    child.on('close', (code) => {
      cleanup();
      if (code === 0) {
        if (stdoutBuf.startsWith('PCT:')) {
          const pct = Number(stdoutBuf.slice(4));
          if (!Number.isNaN(pct)) {
            progressCallback(pct);
          }
        }
        resolve(true);
        return;
      }

      if (!copyStarted) {
        // Add-Type / setup unsupported in this environment: fall back cleanly.
        console.warn(
          '[SmbRemoteClient] Native CopyFileEx unavailable, falling back to chunked copy:',
          stderrBuf.trim(),
        );
        resolve(false);
        return;
      }

      reject(
        new Error(
          stderrBuf.trim() || `Win32 CopyFileEx failed with exit code ${code}`,
        ),
      );
    });
  });
};

const CHUNKED_COPY_MAX_CHUNK = 2 * 1024 * 1024;
const CHUNKED_COPY_MAX_INFLIGHT = 12;
const CHUNKED_COPY_MAX_INFLIGHT_BYTES = 24 * 1024 * 1024;

const copyFileChunked = async (
  src: string,
  dest: string,
  totalBytes: number,
  rateMbps = -1,
  progressCallback: (progress: number) => void = () => {},
  transferControl?: TransferThrottleControl,
): Promise<void> => {
  if (totalBytes === 0) {
    progressCallback(100);
    return;
  }

  const configuredBps = rateMbps > 0 ? rateMbps * 1024 * 1024 : 0;
  const rawInitialBps = transferControl?.initialMaxBytesPerSec ?? 0;
  let dynamicMaxBps = rawInitialBps < 0 ? -1 : Math.max(0, rawInitialBps);
  let rateChanged = false;
  let wakeSignaled = false;
  let wakeResolver: (() => void) | null = null;
  let wakeTimer: NodeJS.Timeout | null = null;

  const notifyWake = () => {
    wakeSignaled = true;
    if (wakeResolver) {
      wakeResolver();
    }
  };

  const waitForWake = (ms: number): Promise<void> => {
    if (wakeSignaled) {
      wakeSignaled = false;
      return Promise.resolve();
    }
    if (ms <= 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      wakeResolver = () => {
        if (wakeTimer) {
          clearTimeout(wakeTimer);
          wakeTimer = null;
        }
        wakeResolver = null;
        wakeSignaled = false;
        resolve();
      };
      wakeTimer = setTimeout(() => {
        wakeTimer = null;
        wakeResolver = null;
        wakeSignaled = false;
        resolve();
      }, ms);
    });
  };

  const unregister = transferControl?.register?.((bps) => {
    const nextBps = bps < 0 ? -1 : Math.max(0, bps);
    if (nextBps !== dynamicMaxBps) {
      dynamicMaxBps = nextBps;
      rateChanged = true;
      notifyWake();
    }
  });

  const getActiveBps = () => {
    if (configuredBps > 0 && dynamicMaxBps > 0) {
      return Math.min(configuredBps, dynamicMaxBps);
    }
    return configuredBps || dynamicMaxBps;
  };

  const readHandle = await fs.promises.open(src, 'r');
  const writeHandle = await fs.promises.open(dest, 'w');
  const inflightWrites = new Set<Promise<void>>();

  try {
    const freeBuffers: Buffer[] = [];
    let readOffset = 0;
    let writtenBytes = 0;
    let inflightBytes = 0;
    let nextDispatchAt = 0;
    let lastReportedPct = -1;
    let writeError: Error | null = null;

    while (readOffset < totalBytes) {
      if (writeError) {
        throw writeError;
      }

      if (dynamicMaxBps < 0) {
        await waitForWake(5000);
        continue;
      }

      if (
        inflightWrites.size >= CHUNKED_COPY_MAX_INFLIGHT ||
        inflightBytes >= CHUNKED_COPY_MAX_INFLIGHT_BYTES
      ) {
        await waitForWake(5000);
        continue;
      }

      const activeBps = getActiveBps();
      if (rateChanged) {
        rateChanged = false;
        nextDispatchAt =
          activeBps > 0 ? Math.min(nextDispatchAt, Date.now() + 250) : 0;
      }

      if (activeBps > 0) {
        const now = Date.now();
        if (now < nextDispatchAt) {
          await waitForWake(nextDispatchAt - now);
          continue;
        }
      } else {
        nextDispatchAt = 0;
      }

      const chunkSize =
        activeBps > 0
          ? Math.min(
              CHUNKED_COPY_MAX_CHUNK,
              Math.max(256 * 1024, Math.floor(activeBps / 4)),
            )
          : CHUNKED_COPY_MAX_CHUNK;

      const bytesToRead = Math.min(totalBytes - readOffset, chunkSize);
      const chunkBuf =
        freeBuffers.pop() ?? Buffer.allocUnsafe(CHUNKED_COPY_MAX_CHUNK);
      const { bytesRead } = await readHandle.read(
        chunkBuf,
        0,
        bytesToRead,
        readOffset,
      );

      if (bytesRead <= 0) {
        freeBuffers.push(chunkBuf);
        break;
      }

      const writeOffset = readOffset;
      readOffset += bytesRead;
      inflightBytes += bytesRead;

      if (activeBps > 0) {
        const now = Date.now();
        nextDispatchAt =
          Math.max(now, nextDispatchAt) + (bytesRead / activeBps) * 1000;
      }

      const writeTask = writeHandle
        .write(chunkBuf, 0, bytesRead, writeOffset)
        .then(() => {
          writtenBytes += bytesRead;
          const pct = Math.min(
            100,
            Math.round((100 * writtenBytes) / totalBytes),
          );
          if (pct !== lastReportedPct) {
            progressCallback(pct);
            lastReportedPct = pct;
          }
        })
        .catch((err: unknown) => {
          if (!writeError) {
            writeError = err instanceof Error ? err : new Error(String(err));
          }
        })
        .finally(() => {
          inflightWrites.delete(writeTask);
          inflightBytes -= bytesRead;
          freeBuffers.push(chunkBuf);
          notifyWake();
        });

      inflightWrites.add(writeTask);
    }

    if (inflightWrites.size > 0) {
      await Promise.allSettled(inflightWrites);
    }

    if (writeError) {
      throw writeError;
    }
  } finally {
    unregister?.();
    if (wakeTimer) {
      clearTimeout(wakeTimer);
    }
    if (inflightWrites.size > 0) {
      await Promise.allSettled(inflightWrites);
    }
    await readHandle.close();
    await writeHandle.close();
  }
};

/**
 * Copy a file using OS native copy (`CopyFileW` / `CopyFileExW`) when unlimited
 * for full Windows Explorer SMB speed, falling back to 4 MB double-buffered
 * chunked copy when rate-limited or on non-Windows.
 */
export const copyFileWithProgress = async (
  src: string,
  dest: string,
  rateMbps = -1,
  progressCallback?: (progress: number) => void,
  transferControl?: TransferThrottleControl,
): Promise<void> => {
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });

  if (rateMbps <= 0 && !progressCallback && !transferControl) {
    await fs.promises.copyFile(src, dest);
    return;
  }

  const stats = await fs.promises.stat(src);
  const totalBytes = stats.size;
  const cb = progressCallback ?? (() => {});

  // For >=16 MB transfers without a static rate limit on Windows, use
  // kernel32!CopyFileEx (low CPU/disk I/O priority + dynamic combat pacing)
  // so SMB2 multi-credit pipelining matches Windows File Explorer speed.
  if (
    rateMbps <= 0 &&
    process.platform === 'win32' &&
    totalBytes >= 16 * 1024 * 1024
  ) {
    const usedNative = await copyFileExWindows(src, dest, cb, transferControl);
    if (usedNative) {
      return;
    }
  }

  await copyFileChunked(src, dest, totalBytes, rateMbps, cb, transferControl);
};

/**
 * Remote storage client backed by an SMB/network share.
 * Uploads asynchronously from local disk, shares recordings across multiple users
 * using per-uploader subdirectories, and caches viewed remote videos locally.
 */
export default class SmbRemoteClient implements RemoteStorageProvider {
  public readonly provider = 'smb' as const;

  private static instance: SmbRemoteClient;

  public static getInstance(): SmbRemoteClient {
    if (!this.instance) {
      this.instance = new this();
    }
    return this.instance;
  }

  private enabled = false;
  private authenticated = false;
  private authorized = false;
  private read = false;
  private write = false;
  private del = false;
  private remotePath = '';
  private clientId = '';
  private usage = 0;
  private limit = 0;
  private pollTimer: NodeJS.Timeout | null = null;
  private pollIntervalMs = 0;
  private combatRateLimitMbps = 5;
  private liveUploadEnabled = false;
  private disableUploadInCombat = false;
  private liveUploader = new SmbLiveUploader();
  private nextPollAt: number | undefined;
  private recordingActive = false;
  private activeUploadTransfers = new Set<(bytesPerSec: number) => void>();
  private activeDownloadTransfers = new Set<(bytesPerSec: number) => void>();
  private lastRefreshAt = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  private resumeTimer: NodeJS.Timeout | null = null;
  private watchDebounceTimer: NodeJS.Timeout | null = null;
  private watchRearmTimer: NodeJS.Timeout | null = null;
  private shareWatcher: fs.FSWatcher | null = null;
  private watchProc: ChildProcess | null = null;
  private dotNetWatcherReady = false;
  private refreshInFlight: Promise<void> | null = null;
  private refreshQueued = false;
  private lastError: string | undefined;
  private loading = false;
  private loadingText: string | undefined;
  private loadingProgress: number | undefined;
  private configureSeq = 0;
  private inFlightReadProbes = new Map<
    string,
    Promise<{ readable: boolean; error?: string }>
  >();

  /**
   * Maps remoteKey (or videoName fallback) -> full path for quick mutations.
   */
  private knownEntries = new Map<string, SmbDiscoveredEntry>();
  private liveEntryKeys = new Set<string>();

  private metadataCache: RemoteMetadataCache;

  private constructor() {
    console.info('[SmbRemoteClient] Creating SMB remote client');
    const userDataDir = app?.getPath ? app.getPath('userData') : process.cwd();

    this.metadataCache = new RemoteMetadataCache(
      path.join(userDataDir, 'smb-metadata-cache.json'),
    );

    powerMonitor?.on?.('resume', () => {
      if (!this.enabled) return;
      console.info(
        '[SmbRemoteClient] System resumed, scheduling SMB watcher & share refresh',
      );
      if (this.resumeTimer) {
        clearTimeout(this.resumeTimer);
      }
      this.resumeTimer = setTimeout(() => {
        this.resumeTimer = null;
        if (!this.enabled) return;
        this.startWatching();
        void this.refreshVideos();
      }, 3000);
    });

    app?.once?.('before-quit', () => {
      this.stopWatching();
    });
  }

  public async ready(): Promise<boolean> {
    return this.enabled && this.authenticated && this.authorized;
  }

  private getEffectiveCombatBytesPerSec(): number {
    if (!this.recordingActive || this.combatRateLimitMbps <= 0) {
      return 0;
    }
    return this.combatRateLimitMbps * 1024 * 1024;
  }

  private getEffectiveUploadBytesPerSec(): number {
    if (this.recordingActive && this.disableUploadInCombat) {
      return -1;
    }
    return this.getEffectiveCombatBytesPerSec();
  }

  private notifyActiveTransfersRate(): void {
    const downloadBps = this.getEffectiveCombatBytesPerSec();
    this.activeDownloadTransfers.forEach((setter) => setter(downloadBps));

    const uploadBps = this.getEffectiveUploadBytesPerSec();
    this.activeUploadTransfers.forEach((setter) => setter(uploadBps));
  }

  private createTransferThrottleControl(
    isUpload = false,
  ): TransferThrottleControl {
    const activeSet = isUpload
      ? this.activeUploadTransfers
      : this.activeDownloadTransfers;
    return {
      initialMaxBytesPerSec: isUpload
        ? this.getEffectiveUploadBytesPerSec()
        : this.getEffectiveCombatBytesPerSec(),
      register: (setter) => {
        activeSet.add(setter);
        return () => {
          activeSet.delete(setter);
        };
      },
    };
  }

  public setRecordingActive(active: boolean): void {
    if (this.recordingActive === active) {
      return;
    }
    this.recordingActive = active;
    this.notifyActiveTransfersRate();

    if (active) {
      if (this.pollTimer) {
        console.info(
          '[SmbRemoteClient] Disabling SMB poll interval while recording is active',
        );
      }
      this.stopPolling();
      return;
    }

    if (
      this.enabled &&
      this.authenticated &&
      this.authorized &&
      this.pollIntervalMs > 0
    ) {
      console.info(
        '[SmbRemoteClient] Re-enabling SMB poll interval after recording',
      );
      if (Date.now() - this.lastRefreshAt >= this.pollIntervalMs) {
        this.refreshVideos().catch((err) =>
          console.warn(
            '[SmbRemoteClient] Post-recording poll catch-up failed:',
            String(err),
          ),
        );
      } else {
        this.startPolling();
      }
    }
  }

  private stopPolling(emit = true): void {
    const hadPoll = this.pollTimer !== null || this.nextPollAt !== undefined;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.nextPollAt = undefined;
    if (emit && hadPoll && this.enabled) {
      this.emitCloudStatus();
    }
  }

  private startPolling(): void {
    this.stopPolling(false);
    if (
      this.recordingActive ||
      this.refreshInFlight ||
      !this.enabled ||
      !this.authenticated ||
      !this.authorized ||
      this.pollIntervalMs <= 0
    ) {
      return;
    }

    this.nextPollAt = Date.now() + this.pollIntervalMs;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      this.nextPollAt = undefined;
      if (this.recordingActive) {
        return;
      }
      this.refreshVideos().catch((err) =>
        console.warn('[SmbRemoteClient] Poll refresh failed:', String(err)),
      );
    }, this.pollIntervalMs);
    this.emitCloudStatus();
  }

  public dispose(): void {
    this.stopPolling();
    this.pollIntervalMs = 0;

    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }

    if (this.resumeTimer) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = null;
    }

    if (this.watchDebounceTimer) {
      clearTimeout(this.watchDebounceTimer);
      this.watchDebounceTimer = null;
    }

    if (this.watchRearmTimer) {
      clearTimeout(this.watchRearmTimer);
      this.watchRearmTimer = null;
    }

    this.stopWatching();
    void this.liveUploader.abortAll();

    this.enabled = false;
    this.authenticated = false;
    this.authorized = false;
    this.read = false;
    this.write = false;
    this.del = false;
    this.usage = 0;
    this.limit = 0;
    this.lastError = undefined;
    this.loading = false;
    this.loadingText = undefined;
    this.loadingProgress = undefined;
    this.refreshQueued = false;
    this.knownEntries.clear();
    this.liveEntryKeys.clear();
  }

  public async configure(): Promise<void> {
    const seq = ++this.configureSeq;
    console.info('[SmbRemoteClient] Configuring SMB remote client');
    this.dispose();

    const cfg = getCloudConfig();
    this.enabled = cfg.cloudStorage && cfg.cloudProvider === 'smb';
    this.remotePath = cfg.smbRemotePath.trim();
    this.clientId = cfg.remoteClientId;
    this.combatRateLimitMbps =
      typeof cfg.remoteCombatRateLimitMbps === 'number'
        ? Math.max(0, cfg.remoteCombatRateLimitMbps)
        : 5;
    this.liveUploadEnabled = Boolean(cfg.smbLiveUpload);
    this.disableUploadInCombat = Boolean(cfg.cloudUploadDisableInCombat);
    this.limit = 0;
    this.notifyActiveTransfersRate();
    getSharedViewCache().resetLoadedState();

    if (!this.enabled) {
      console.info('[SmbRemoteClient] SMB remote storage disabled');
      await this.refreshStatus();
      return;
    }

    if (!this.remotePath) {
      this.lastError = 'SMB share path is not configured';
      console.warn('[SmbRemoteClient]', this.lastError);
      await this.refreshStatus();
      return;
    }

    console.info('[SmbRemoteClient] Probing share:', this.remotePath);
    const probe = await this.probeShare(this.remotePath);

    if (seq !== this.configureSeq) {
      return;
    }

    console.info('[SmbRemoteClient] Probe result:', probe);

    if (!probe.readable) {
      this.lastError = probe.error || 'SMB share path is unreachable';
      console.warn('[SmbRemoteClient] Share check failed:', this.lastError);
      await this.refreshStatus();

      // Auto-retry in case VPN/Tailscale or SMB server wasn't ready at boot.
      this.retryTimer = setTimeout(() => {
        if (this.enabled && seq === this.configureSeq) {
          void this.configure();
        }
      }, 30000);
      return;
    }

    this.read = true;
    this.write = probe.writable;
    this.del = probe.writable;
    this.authenticated = true;
    this.authorized = !cfg.cloudUpload || this.write;

    if (cfg.cloudUpload && !this.write) {
      this.lastError =
        'SMB share is read-only; upload disabled or unauthorized';
    }

    // Push resolved permissions/status immediately before scanning the share.
    await this.refreshStatus();

    try {
      await this.metadataCache.load();
      if (seq !== this.configureSeq) {
        return;
      }
      await this.refreshVideos();
    } catch (error) {
      console.error('[SmbRemoteClient] Initial video refresh failed:', error);
    }

    if (seq !== this.configureSeq) {
      return;
    }

    // Watch share via SMB2 CHANGE_NOTIFY (Win32 ReadDirectoryChangesW).
    this.startWatching();

    // Optional fallback safety-net poll (0 = pure CHANGE_NOTIFY; paused while recording).
    this.pollIntervalMs =
      cfg.remotePollIntervalSec > 0
        ? Math.max(15, cfg.remotePollIntervalSec) * 1000
        : 0;
    this.startPolling();
  }

  private withTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    onTimeout: () => T,
  ): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => {
          resolve(onTimeout());
        }, timeoutMs);
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  private scheduleWatchRearm(delayMs = 10000): void {
    if (!this.enabled || this.watchRearmTimer) {
      return;
    }

    this.watchRearmTimer = setTimeout(() => {
      this.watchRearmTimer = null;
      if (this.enabled) {
        this.startWatching();
      }
    }, delayMs);
  }

  private stopWatching(): void {
    const wasWatching =
      this.shareWatcher !== null ||
      this.watchProc !== null ||
      this.dotNetWatcherReady;

    if (this.shareWatcher) {
      const prevWatcher = this.shareWatcher;
      this.shareWatcher = null;
      try {
        prevWatcher.close();
      } catch {
        // Ignore close error on broken handle.
      }
    }

    if (this.watchProc) {
      const proc = this.watchProc;
      this.watchProc = null;
      try {
        proc.kill();
      } catch {
        // Ignore kill error if process already exited.
      }
    }

    this.dotNetWatcherReady = false;

    if (wasWatching && this.enabled) {
      this.emitCloudStatus();
    }
  }

  private handleWatchEvent(relPath: string): void {
    if (relPath) {
      const parts = relPath.split(/[\\/]/);
      if (parts.some((p) => isIgnoredEntry(p))) {
        return;
      }

      const normalizedRel = relPath.replace(/\\/g, '/');
      if (normalizedRel.toLowerCase().endsWith('.m3u8')) {
        return;
      }

      if (
        normalizedRel.toLowerCase().endsWith('.mp4') &&
        this.liveEntryKeys.has(normalizedRel)
      ) {
        return;
      }
    }

    if (this.watchDebounceTimer) {
      clearTimeout(this.watchDebounceTimer);
    }

    this.watchDebounceTimer = setTimeout(() => {
      console.info(
        '[SmbRemoteClient] SMB change detected, refreshing:',
        relPath || '(root)',
      );
      this.refreshVideos().catch((err) =>
        console.warn('[SmbRemoteClient] Watch refresh failed:', String(err)),
      );
    }, 1000);
  }

  private startDotNetWatching(): void {
    this.stopWatching();

    if (!this.enabled || !this.remotePath || process.platform !== 'win32') {
      return;
    }

    console.info(
      '[SmbRemoteClient] Starting .NET FileSystemWatcher on:',
      this.remotePath,
    );

    const proc = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-EncodedCommand',
        DOTNET_WATCHER_ENCODED,
      ],
      {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          WCR_WATCH_PATH: this.remotePath,
          WCR_PARENT_PID: String(process.pid),
        },
      },
    );

    this.watchProc = proc;
    let stdoutBuf = '';
    let stderrBuf = '';

    proc.stdout?.on('data', (chunk: Buffer) => {
      if (this.watchProc !== proc) {
        return;
      }
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';
      for (const raw of lines) {
        const line = raw.trim();
        if (line === 'READY') {
          this.dotNetWatcherReady = true;
          this.emitCloudStatus();
          console.info(
            '[SmbRemoteClient] .NET FileSystemWatcher active on:',
            this.remotePath,
          );
        } else if (line.startsWith('EVT:')) {
          this.handleWatchEvent(line.slice(4));
        }
      }
    });

    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });

    proc.on('error', (err) => {
      if (this.watchProc !== proc) {
        return;
      }
      console.warn(
        '[SmbRemoteClient] .NET FileSystemWatcher process error, will re-arm:',
        String(err),
      );
      this.watchProc = null;
      this.dotNetWatcherReady = false;
      this.emitCloudStatus();
      this.scheduleWatchRearm(10000);
    });

    proc.on('exit', (code) => {
      if (this.watchProc !== proc) {
        return;
      }
      const errDetail = stderrBuf.trim();
      console.warn(
        '[SmbRemoteClient] .NET FileSystemWatcher exited unexpectedly, will re-arm:',
        `code=${code}${errDetail ? ` (${errDetail})` : ''}`,
      );
      this.watchProc = null;
      this.dotNetWatcherReady = false;
      this.emitCloudStatus();
      this.scheduleWatchRearm(10000);
    });
  }

  private startWatching(): void {
    this.stopWatching();

    if (!this.enabled || !this.remotePath) {
      return;
    }

    // Electron 45's libuv fs.watch fails immediately with UNKNOWN (-4094) on
    // Windows SMB UNC shares, so use .NET FileSystemWatcher directly for UNC.
    if (process.platform === 'win32' && this.remotePath.startsWith('\\\\')) {
      this.startDotNetWatching();
      return;
    }

    try {
      console.info(
        '[SmbRemoteClient] Starting SMB CHANGE_NOTIFY watcher on:',
        this.remotePath,
      );

      const watcher = fs.watch(
        this.remotePath,
        { recursive: true },
        (_eventType, filename) => {
          this.handleWatchEvent(filename ? String(filename) : '');
        },
      );

      this.shareWatcher = watcher;
      this.emitCloudStatus();

      watcher.on('error', (err: NodeJS.ErrnoException) => {
        if (this.shareWatcher !== watcher) {
          return;
        }
        this.shareWatcher = null;
        try {
          watcher.close();
        } catch {
          // Ignore close error on broken handle.
        }
        this.emitCloudStatus();

        if (
          process.platform === 'win32' &&
          (err?.code === 'UNKNOWN' || err?.errno === -4094)
        ) {
          console.warn(
            '[SmbRemoteClient] Native fs.watch failed with UNKNOWN (-4094), falling back to .NET FileSystemWatcher',
          );
          this.startDotNetWatching();
          return;
        }

        console.warn(
          '[SmbRemoteClient] CHANGE_NOTIFY watcher error, will re-arm:',
          String(err),
        );
        this.scheduleWatchRearm(10000);
      });

      watcher.on('close', () => {
        if (this.shareWatcher !== watcher) {
          return;
        }
        console.warn(
          '[SmbRemoteClient] CHANGE_NOTIFY watcher closed unexpectedly, will re-arm',
        );
        this.shareWatcher = null;
        this.emitCloudStatus();
        this.scheduleWatchRearm(10000);
      });
    } catch (err) {
      const errnoErr = err as NodeJS.ErrnoException;
      if (
        process.platform === 'win32' &&
        (errnoErr?.code === 'UNKNOWN' || errnoErr?.errno === -4094)
      ) {
        console.warn(
          '[SmbRemoteClient] Native fs.watch threw UNKNOWN (-4094), falling back to .NET FileSystemWatcher',
        );
        this.startDotNetWatching();
        return;
      }
      console.warn(
        '[SmbRemoteClient] Failed starting CHANGE_NOTIFY watcher, will re-arm:',
        String(err),
      );
      this.scheduleWatchRearm(10000);
    }
  }

  /**
   * Test connectivity and permissions for a given SMB path without mutating state.
   */
  public async testConnection(targetPath: string): Promise<{
    ok: boolean;
    readable: boolean;
    writable: boolean;
    error?: string;
  }> {
    const trimmed = targetPath.trim();
    if (!trimmed) {
      return {
        ok: false,
        readable: false,
        writable: false,
        error: 'Share path cannot be empty',
      };
    }

    const res = await this.probeShare(trimmed);
    return {
      ok: res.readable,
      readable: res.readable,
      writable: res.writable,
      error: res.error,
    };
  }

  private runReadProbeOp(
    targetPath: string,
  ): Promise<{ readable: boolean; error?: string }> {
    const existing = this.inFlightReadProbes.get(targetPath);
    if (existing) {
      return existing;
    }

    const op = (async (): Promise<{ readable: boolean; error?: string }> => {
      const start = Date.now();
      let step = 'stat';
      try {
        const stats = await fs.promises.stat(targetPath);
        if (!stats.isDirectory()) {
          return {
            readable: false,
            error: 'Configured path is not a directory',
          };
        }

        step = 'opendir';
        const dir = await fs.promises.opendir(targetPath);
        try {
          await dir.read();
        } finally {
          await dir.close();
        }

        const elapsed = Date.now() - start;
        if (elapsed > 2000) {
          console.info(
            `[SmbRemoteClient] Read probe succeeded in ${elapsed}ms`,
          );
        }
        return { readable: true };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.warn(
          `[SmbRemoteClient] Read probe failed at ${step} after ${Date.now() - start}ms:`,
          msg,
        );
        return { readable: false, error: msg };
      }
    })();

    this.inFlightReadProbes.set(targetPath, op);
    void op.finally(() => {
      if (this.inFlightReadProbes.get(targetPath) === op) {
        this.inFlightReadProbes.delete(targetPath);
      }
    });
    return op;
  }

  private async probeShare(targetPath: string): Promise<{
    readable: boolean;
    writable: boolean;
    error?: string;
  }> {
    const readTimeoutMs = 15000;
    const readRes = await this.withTimeout(
      this.runReadProbeOp(targetPath),
      readTimeoutMs,
      () => ({
        readable: false,
        error: `SMB read check timed out after ${Math.round(readTimeoutMs / 1000)}s`,
      }),
    );

    if (!readRes.readable) {
      return {
        readable: false,
        writable: false,
        error: readRes.error,
      };
    }

    // Verify real write+delete permission separately so a slow/blocked write
    // never hides read access to the share.
    const probeFile = path.join(
      targetPath,
      `.wcr-probe-${this.clientId || 'test'}-${Date.now()}`,
    );

    const writeStart = Date.now();
    const writeTimeoutMs = 5000;
    const writeRes = await this.withTimeout(
      (async (): Promise<{ writable: boolean; reason?: string }> => {
        try {
          await fs.promises.writeFile(probeFile, 'ok', 'utf-8');
          await fs.promises.unlink(probeFile);
          return { writable: true };
        } catch (err) {
          return {
            writable: false,
            reason: err instanceof Error ? err.message : String(err),
          };
        }
      })(),
      writeTimeoutMs,
      () => ({
        writable: false,
        reason: `write check timed out after ${Math.round(writeTimeoutMs / 1000)}s`,
      }),
    );

    if (!writeRes.writable) {
      console.warn(
        `[SmbRemoteClient] Write probe marked share read-only after ${Date.now() - writeStart}ms:`,
        writeRes.reason,
      );
    }

    return {
      readable: true,
      writable: writeRes.writable,
    };
  }

  private isWatchActive(): boolean {
    return (
      this.shareWatcher !== null ||
      (this.watchProc !== null && this.dotNetWatcherReady)
    );
  }

  private emitCloudStatus(): void {
    send('updateCloudStatus', this.buildCloudStatus());
  }

  private buildCloudStatus(): CloudStatus {
    const pollActive = this.pollTimer !== null && this.pollIntervalMs > 0;
    return {
      provider: 'smb',
      enabled: this.enabled,
      authenticated: this.authenticated,
      authorized: this.authorized,
      guild: this.remotePath,
      available: [],
      read: this.read,
      write: this.write,
      del: this.del,
      usage: this.usage,
      limit: this.limit,
      migrated: false,
      error: this.lastError,
      loading: this.loading,
      loadingText: this.loadingText,
      loadingProgress: this.loadingProgress,
      watchActive: this.isWatchActive(),
      pollIntervalMs: pollActive ? this.pollIntervalMs : 0,
      nextPollAt: pollActive ? this.nextPollAt : undefined,
    };
  }

  private setLoadingState(
    loading: boolean,
    loadingText?: string,
    loadingProgress?: number,
  ): void {
    this.loading = loading;
    this.loadingText = loadingText;
    this.loadingProgress = loadingProgress;
    send('updateCloudStatus', this.buildCloudStatus());
  }

  public async refreshStatus(): Promise<void> {
    const status = this.buildCloudStatus();

    const rdy = await this.ready();

    if (!rdy) {
      send('setCloudVideos', []);
    }

    send('updateCloudStatus', status);
  }

  public async refreshVideos(
    preloadedEntries?: SmbDiscoveredEntry[],
  ): Promise<void> {
    if (this.refreshInFlight) {
      this.refreshQueued = true;
      return this.refreshInFlight;
    }

    this.refreshInFlight = (async () => {
      try {
        this.stopPolling(false);
        if (await this.ready()) {
          this.setLoadingState(true, 'Scanning share...', undefined);
        }
        const videos = await this.getVideos(preloadedEntries);
        send('setCloudVideos', videos);
      } finally {
        this.lastRefreshAt = Date.now();
        this.loading = false;
        this.loadingText = undefined;
        this.loadingProgress = undefined;
        this.refreshInFlight = null;
        if (this.refreshQueued) {
          this.refreshQueued = false;
          await this.refreshStatus();
          void this.refreshVideos();
        } else if (
          !this.recordingActive &&
          this.enabled &&
          this.authenticated &&
          this.authorized &&
          this.pollIntervalMs > 0
        ) {
          this.startPolling();
        } else {
          await this.refreshStatus();
        }
      }
    })();

    return this.refreshInFlight;
  }

  private async getVideos(
    preloadedEntries?: SmbDiscoveredEntry[],
  ): Promise<RendererVideo[]> {
    const rdy = await this.ready();
    if (!rdy) {
      return [];
    }

    const entries = preloadedEntries ?? (await this.discoverEntries());
    this.knownEntries.clear();
    this.usage = 0;

    entries.forEach((entry) => {
      this.knownEntries.set(entry.remoteKey, entry);
      this.usage += entry.mp4Size;
    });

    await this.metadataCache.load();
    const { cached, missing, pruned } = this.metadataCache.reconcile(
      entries.map((e) => ({ key: e.remoteKey, version: e.jsonVersion })),
    );

    let cacheDirty = pruned;

    if (missing.length > 0) {
      const missingEntries = entries.filter((e) =>
        missing.includes(e.remoteKey),
      );
      const batchSize = 32;
      this.setLoadingState(true, `Loading 0/${missingEntries.length}...`, 0);

      for (let i = 0; i < missingEntries.length; i += batchSize) {
        const batch = missingEntries.slice(i, i + batchSize);
        const results = await Promise.all(
          batch.map(async (entry) => {
            try {
              const raw = await fs.promises.readFile(entry.jsonPath, 'utf-8');
              const metadata = JSON.parse(raw) as Metadata;
              convertKoreanVideoCategory(metadata);
              return { entry, metadata };
            } catch (err) {
              console.warn(
                '[SmbRemoteClient] Failed reading metadata:',
                entry.jsonPath,
                String(err),
              );
              return null;
            }
          }),
        );

        results.forEach((res) => {
          if (!res) return;
          cached.set(res.entry.remoteKey, res.metadata);
          this.metadataCache.set(
            res.entry.remoteKey,
            res.entry.jsonVersion,
            res.metadata,
          );
          cacheDirty = true;
        });

        const doneCount = Math.min(missingEntries.length, i + batch.length);
        const pct = Math.round((doneCount / missingEntries.length) * 100);
        this.setLoadingState(
          true,
          `Loading ${doneCount}/${missingEntries.length} (${pct}%)`,
          pct,
        );
      }
    }

    if (cacheDirty) {
      await this.metadataCache.save();
    }

    const rendererVideos: RendererVideo[] = [];
    const nextLiveKeys = new Set<string>();

    entries.forEach((entry) => {
      const metadata = cached.get(entry.remoteKey);
      if (!metadata || metadata.delete) {
        return;
      }

      if (metadata.live) {
        nextLiveKeys.add(entry.remoteKey);
      }

      const videoName = path.basename(entry.mp4Path, '.mp4');
      rendererVideos.push({
        ...metadata,
        videoName,
        mtime: entry.mp4MtimeMs,
        videoSource: entry.mp4Path,
        isProtected: Boolean(metadata.protected),
        cloud: true,
        multiPov: [],
        uniqueId: `${entry.remoteKey}-cloud`,
        remoteKey: entry.remoteKey,
      });
    });

    this.liveEntryKeys = nextLiveKeys;
    await populateManualFileOwners(rendererVideos);

    void this.pruneExpiredMovedMarkers();

    console.info(
      '[SmbRemoteClient] Loaded',
      rendererVideos.length,
      'videos from SMB share',
    );

    return rendererVideos;
  }

  /**
   * Return a matcher identifying which local videos are already finalized
   * on the SMB share (excluding staged LIVE files), or `null` if unreachable.
   */
  public async getUploadedMatcher(): Promise<UploadedVideoMatcher | null> {
    if (!(await this.ready())) {
      return null;
    }

    let entries: SmbDiscoveredEntry[];
    try {
      await fs.promises.access(this.remotePath);
      entries = await this.discoverEntries();
    } catch (err) {
      console.warn(
        '[SmbRemoteClient] Failed querying SMB share for storage cleanup:',
        String(err),
      );
      return null;
    }

    const uploadedKeys = new Set<string>();
    entries.forEach((entry) => {
      if (
        entry.mp4Size > 0 &&
        !entry.remoteKey.startsWith(`${LIVE_STAGE_DIR}/`) &&
        !entry.remoteKey.startsWith(`${LIVE_STAGE_DIR}\\`)
      ) {
        uploadedKeys.add(entry.remoteKey);
      }
    });

    return (filePath: string, metadata: Metadata) => {
      const fileName = path.basename(filePath);
      const expectedKey = `${this.buildUploaderDir(metadata)}/${fileName}`;
      return uploadedKeys.has(expectedKey) || uploadedKeys.has(fileName);
    };
  }

  /**
   * Enumerate SMB root and depth-1 subdirectories in a single Windows SMB2
   * QUERY_DIRECTORY pass via .NET DirectoryInfo to avoid N*stat round-trips.
   */
  private runWindowsShareEnumeration(rootPath: string): Promise<Array<{
    prefix: string;
    name: string;
    isDir: boolean;
    isLink: boolean;
    size: number;
    mtimeMs: number;
  }> | null> {
    if (process.platform !== 'win32') {
      return Promise.resolve(null);
    }

    const script = `
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$t = [char]9
$root = $env:WCR_SMB_ROOT
$subDirs = New-Object System.Collections.Generic.List[string]
try {
  $di = [System.IO.DirectoryInfo]::new($root)
  foreach ($f in $di.EnumerateFileSystemInfos()) {
    $name = $f.Name
    if ($name -eq '@eaDir' -or $name -eq '#recycle' -or $name -eq '.temp' -or $name -eq 'desktop.ini' -or $name -eq 'Thumbs.db' -or $name -eq '.DS_Store' -or $name.StartsWith('.Trash') -or $name.StartsWith('.wcr-probe-') -or $name.EndsWith('.part')) {
      continue
    }
    $isDir = ($f.Attributes -band [System.IO.FileAttributes]::Directory) -ne 0
    $isLink = ($f.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0
    if ($isDir) {
      $subDirs.Add($name)
      continue
    }
    if (-not $isLink -and -not $name.EndsWith('.mp4') -and -not $name.EndsWith('.json') -and -not $name.EndsWith('.m3u8')) {
      continue
    }
    $size = if ($isLink) { 0 } else { $f.Length }
    $utc = [DateTime]::SpecifyKind($f.LastWriteTimeUtc, [DateTimeKind]::Utc)
    $mtime = ([DateTimeOffset]$utc).ToUnixTimeMilliseconds()
    $linkFlag = if ($isLink) { '1' } else { '0' }
    [Console]::Out.WriteLine("ENT\${t}.\${t}\${name}\${t}0\${t}\${linkFlag}\${t}\${size}\${t}\${mtime}")
  }
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
foreach ($subName in $subDirs) {
  try {
    $sdi = [System.IO.DirectoryInfo]::new([System.IO.Path]::Combine($root, $subName))
    foreach ($f in $sdi.EnumerateFileSystemInfos()) {
      $name = $f.Name
      if (-not $name.EndsWith('.mp4') -and -not $name.EndsWith('.json') -and -not $name.EndsWith('.m3u8')) {
        continue
      }
      if ($name.StartsWith('.Trash') -or $name.StartsWith('.wcr-probe-') -or $name.EndsWith('.part')) {
        continue
      }
      $isDir = ($f.Attributes -band [System.IO.FileAttributes]::Directory) -ne 0
      if ($isDir) { continue }
      $isLink = ($f.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0
      $size = if ($isLink) { 0 } else { $f.Length }
      $utc = [DateTime]::SpecifyKind($f.LastWriteTimeUtc, [DateTimeKind]::Utc)
      $mtime = ([DateTimeOffset]$utc).ToUnixTimeMilliseconds()
      $linkFlag = if ($isLink) { '1' } else { '0' }
      [Console]::Out.WriteLine("ENT\${t}\${subName}\${t}\${name}\${t}0\${t}\${linkFlag}\${t}\${size}\${t}\${mtime}")
    }
  } catch {
  }
}
`;

    const encoded = Buffer.from(script, 'utf16le').toString('base64');

    return new Promise((resolve) => {
      execFile(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-NoLogo',
          '-ExecutionPolicy',
          'Bypass',
          '-EncodedCommand',
          encoded,
        ],
        {
          env: { ...process.env, WCR_SMB_ROOT: rootPath },
          maxBuffer: 64 * 1024 * 1024,
          timeout: 30000,
          windowsHide: true,
        },
        (err, stdout) => {
          if (err) {
            console.warn(
              '[SmbRemoteClient] Fast SMB batch enumeration failed, falling back to Node fs:',
              err.message,
            );
            resolve(null);
            return;
          }

          const rows: Array<{
            prefix: string;
            name: string;
            isDir: boolean;
            isLink: boolean;
            size: number;
            mtimeMs: number;
          }> = [];

          const lines = stdout.split(/\r?\n/);
          for (const line of lines) {
            if (!line.startsWith('ENT\t')) continue;
            const parts = line.split('\t');
            if (parts.length !== 7) continue;

            const prefix = parts[1] === '.' ? '' : parts[1];
            const name = parts[2];
            const isDir = parts[3] === '1';
            const isLink = parts[4] === '1';
            const size = Number(parts[5]) || 0;
            const mtimeMs = Number(parts[6]) || 0;
            rows.push({ prefix, name, isDir, isLink, size, mtimeMs });
          }

          resolve(rows);
        },
      );
    });
  }

  /**
   * Discover MP4 + JSON pairs in the SMB root and 1-level uploader subfolders.
   */
  private async discoverEntries(): Promise<SmbDiscoveredEntry[]> {
    const start = Date.now();
    const fastRows = await this.runWindowsShareEnumeration(this.remotePath);
    if (fastRows !== null) {
      const entries = await this.buildEntriesFromWindowsRows(fastRows);
      console.info(
        `[SmbRemoteClient] Discovered ${entries.length} video(s) in ${Date.now() - start}ms (batch SMB pass)`,
      );
      return entries;
    }

    const entries = await this.discoverEntriesNode();
    console.info(
      '[SmbRemoteClient] Discovered',
      entries.length,
      `video(s) in ${Date.now() - start}ms`,
    );
    return entries;
  }

  private async pruneExpiredMovedMarkers(): Promise<void> {
    if (!this.write || !this.remotePath) {
      return;
    }

    const liveDir = path.join(this.remotePath, LIVE_STAGE_DIR);
    let names: string[];
    try {
      names = await fs.promises.readdir(liveDir);
    } catch {
      return;
    }

    const now = Date.now();
    await Promise.all(
      names
        .filter((name) => name.endsWith('.moved.json'))
        .map(async (name) => {
          const fullPath = path.join(liveDir, name);
          try {
            const raw = await fs.promises.readFile(fullPath, 'utf-8');
            const parsed = JSON.parse(raw) as { createdAt?: number };
            const createdAt =
              typeof parsed.createdAt === 'number'
                ? parsed.createdAt
                : (await fs.promises.stat(fullPath)).mtimeMs;
            if (now - createdAt >= MOVED_MARKER_TTL_MS) {
              await fs.promises.unlink(fullPath).catch(() => {});
            }
          } catch {
            // Best-effort cleanup; skip readable/locked files.
          }
        }),
    );
  }

  private async buildEntriesFromWindowsRows(
    rows: Array<{
      prefix: string;
      name: string;
      isDir: boolean;
      isLink: boolean;
      size: number;
      mtimeMs: number;
    }>,
  ): Promise<SmbDiscoveredEntry[]> {
    type FileMeta = {
      name: string;
      isLink: boolean;
      size: number;
      mtimeMs: number;
    };

    const byPrefix = new Map<string, Map<string, FileMeta>>();
    const symlinkDirsToCheck: string[] = [];

    for (const row of rows) {
      if (row.prefix === '' && row.isLink && !row.isDir) {
        symlinkDirsToCheck.push(row.name);
        continue;
      }

      if (isIgnoredEntry(row.name) || row.isDir) {
        continue;
      }

      let map = byPrefix.get(row.prefix);
      if (!map) {
        map = new Map<string, FileMeta>();
        byPrefix.set(row.prefix, map);
      }
      map.set(row.name, {
        name: row.name,
        isLink: row.isLink,
        size: row.size,
        mtimeMs: row.mtimeMs,
      });
    }

    // Traverse any root-level symlink that targets a folder without Directory attr.
    for (const name of symlinkDirsToCheck) {
      const fullPath = path.join(this.remotePath, name);
      try {
        const targetStat = await fs.promises.stat(fullPath);
        if (targetStat.isDirectory()) {
          const names = await fs.promises.readdir(fullPath);
          const map = new Map<string, FileMeta>();
          for (const child of names) {
            if (isIgnoredEntry(child)) continue;
            if (
              !child.endsWith('.mp4') &&
              !child.endsWith('.json') &&
              !child.endsWith('.m3u8')
            )
              continue;
            map.set(child, {
              name: child,
              isLink: true, // Force stat below since readdir has no size/mtime.
              size: 0,
              mtimeMs: 0,
            });
          }
          byPrefix.set(name, map);
        }
      } catch {
        // Ignore broken symlink.
      }
    }

    const entries: SmbDiscoveredEntry[] = [];
    const pairsNeedingStat: Array<{
      remoteKey: string;
      mp4Path: string;
      jsonPath: string;
      m3u8Path?: string;
    }> = [];

    for (const [prefix, files] of byPrefix.entries()) {
      const dir = prefix ? path.join(this.remotePath, prefix) : this.remotePath;

      for (const [name, mp4Meta] of files.entries()) {
        if (!name.endsWith('.mp4')) continue;
        const base = name.slice(0, -4);
        const jsonName = `${base}.json`;
        const jsonMeta = files.get(jsonName);
        if (!jsonMeta) continue;

        const m3u8Name = `${base}.m3u8`;
        const m3u8Path = files.has(m3u8Name)
          ? path.join(dir, m3u8Name)
          : undefined;

        const remoteKey = prefix ? `${prefix}/${name}` : name;
        const mp4Path = path.join(dir, name);
        const jsonPath = path.join(dir, jsonName);

        if (!mp4Meta.isLink && !jsonMeta.isLink) {
          entries.push({
            remoteKey,
            mp4Path,
            jsonPath,
            m3u8Path,
            mp4Size: mp4Meta.size,
            mp4MtimeMs: mp4Meta.mtimeMs,
            jsonVersion: `${jsonMeta.mtimeMs}:${jsonMeta.size}:${mp4Meta.size}`,
          });
        } else {
          pairsNeedingStat.push({ remoteKey, mp4Path, jsonPath, m3u8Path });
        }
      }
    }

    if (pairsNeedingStat.length > 0) {
      const extra = await this.statPairBatch(pairsNeedingStat);
      entries.push(...extra);
    }

    return entries;
  }

  private async discoverEntriesNode(): Promise<SmbDiscoveredEntry[]> {
    const subDirs: Array<{ dir: string; prefix: string }> = [];
    const rawPairs: Array<{
      remoteKey: string;
      mp4Path: string;
      jsonPath: string;
      m3u8Path?: string;
    }> = [];

    try {
      const rootDirents = await fs.promises.readdir(this.remotePath, {
        withFileTypes: true,
      });

      const rootNames = new Set<string>();

      for (const dirent of rootDirents) {
        if (isIgnoredEntry(dirent.name)) {
          continue;
        }

        let isDir = dirent.isDirectory();
        if (!isDir && dirent.isSymbolicLink()) {
          try {
            const targetStat = await fs.promises.stat(
              path.join(this.remotePath, dirent.name),
            );
            isDir = targetStat.isDirectory();
          } catch {
            isDir = false;
          }
        }

        if (isDir) {
          subDirs.push({
            dir: path.join(this.remotePath, dirent.name),
            prefix: dirent.name,
          });
        } else {
          rootNames.add(dirent.name);
        }
      }

      // Collect root pairs directly from rootDirents without a second readdir.
      this.collectPairsFromNames(rootNames, this.remotePath, '', rawPairs);
    } catch (error) {
      console.error('[SmbRemoteClient] Failed listing root share:', error);
      return [];
    }

    console.info(
      '[SmbRemoteClient] Scanning',
      subDirs.length + 1,
      'share folder(s)',
    );

    for (const { dir, prefix } of subDirs) {
      try {
        const names = await fs.promises.readdir(dir);
        this.collectPairsFromNames(new Set(names), dir, prefix, rawPairs);
      } catch (err) {
        console.warn('[SmbRemoteClient] Failed reading dir:', dir, String(err));
      }
    }

    return this.statPairBatch(rawPairs);
  }

  private collectPairsFromNames(
    nameSet: Set<string>,
    dir: string,
    prefix: string,
    out: Array<{
      remoteKey: string;
      mp4Path: string;
      jsonPath: string;
      m3u8Path?: string;
    }>,
  ): void {
    nameSet.forEach((name) => {
      if (isIgnoredEntry(name) || !name.endsWith('.mp4')) {
        return;
      }

      const base = name.slice(0, -4);
      const jsonName = `${base}.json`;
      if (!nameSet.has(jsonName)) {
        return;
      }

      const m3u8Name = `${base}.m3u8`;
      const m3u8Path = nameSet.has(m3u8Name)
        ? path.join(dir, m3u8Name)
        : undefined;

      const remoteKey = prefix ? `${prefix}/${name}` : name;
      out.push({
        remoteKey,
        mp4Path: path.join(dir, name),
        jsonPath: path.join(dir, jsonName),
        m3u8Path,
      });
    });
  }

  private async statPairBatch(
    rawPairs: Array<{
      remoteKey: string;
      mp4Path: string;
      jsonPath: string;
      m3u8Path?: string;
    }>,
  ): Promise<SmbDiscoveredEntry[]> {
    const entries: SmbDiscoveredEntry[] = [];
    const batchSize = 32;

    for (let i = 0; i < rawPairs.length; i += batchSize) {
      const batch = rawPairs.slice(i, i + batchSize);
      const batchResults = await Promise.all(
        batch.map(async (pair) => {
          try {
            const [mp4Stat, jsonStat] = await Promise.all([
              fs.promises.stat(pair.mp4Path),
              fs.promises.stat(pair.jsonPath),
            ]);

            return {
              remoteKey: pair.remoteKey,
              mp4Path: pair.mp4Path,
              jsonPath: pair.jsonPath,
              m3u8Path: pair.m3u8Path,
              mp4Size: mp4Stat.size,
              mp4MtimeMs: mp4Stat.mtimeMs,
              jsonVersion: `${jsonStat.mtimeMs}:${jsonStat.size}:${mp4Stat.size}`,
            } as SmbDiscoveredEntry;
          } catch {
            return null;
          }
        }),
      );

      batchResults.forEach((item) => {
        if (item) entries.push(item);
      });
    }

    return entries;
  }

  private buildUploaderDir(metadata?: Partial<Metadata>): string {
    const rawName = metadata?.player?._name?.trim();
    const rawRealm = metadata?.player?._realm?.trim();

    if (rawName && rawRealm) {
      return `${sanitizePathSegment(rawName)}-${sanitizePathSegment(rawRealm)}`;
    }

    const playerName = rawName ? sanitizePathSegment(rawName) : 'player';
    const shortId = sanitizePathSegment(this.clientId || 'default');
    return `${playerName}-${shortId}`;
  }

  public isLiveUploadEnabled(): boolean {
    return (
      this.enabled &&
      this.authenticated &&
      this.authorized &&
      this.write &&
      this.liveUploadEnabled &&
      !this.disableUploadInCombat
    );
  }

  public async startLiveUpload(
    sourcePath: string,
    metadata?: Partial<Metadata>,
    rate = -1,
    finalBaseName?: string,
  ): Promise<boolean> {
    if (!this.isLiveUploadEnabled() || !(await this.ready())) {
      return false;
    }

    const uploaderDir = this.buildUploaderDir(metadata);
    const liveMetadata =
      finalBaseName && metadata && 'combatants' in metadata
        ? (metadata as Metadata)
        : undefined;

    const targetDir =
      finalBaseName && liveMetadata
        ? path.join(this.remotePath, LIVE_STAGE_DIR)
        : path.join(this.remotePath, uploaderDir);

    const stagedBaseName =
      finalBaseName && liveMetadata
        ? `${uploaderDir} - ${finalBaseName}`
        : finalBaseName;

    console.info(
      '[SmbRemoteClient] Starting live SMB upload:',
      sourcePath,
      '-> dir:',
      targetDir,
    );

    return this.liveUploader.startSession({
      sourcePath,
      targetDir,
      finalBaseName: stagedBaseName,
      liveMetadata,
      onLivePublished: () => {
        void this.refreshVideos();
      },
      onLiveAborted: () => {
        void this.refreshVideos();
      },
      rateLimitMbps: rate,
      transferControl: this.createTransferThrottleControl(),
    });
  }

  public async finalizeLiveUpload(
    sourcePath: string,
    finalBaseName: string,
    rate = -1,
    progressCallback: (progress: number) => void = () => {},
    metadata?: Metadata,
  ): Promise<boolean> {
    if (!(await this.ready()) || !this.write) {
      await this.liveUploader.abortSession(sourcePath);
      return false;
    }

    const finalTargetDir = path.join(
      this.remotePath,
      this.buildUploaderDir(metadata),
    );

    const ok = await this.liveUploader.finalizeSession({
      sourcePath,
      finalBaseName,
      finalTargetDir,
      rateLimitMbps: rate,
      progressCallback,
      metadata,
    });

    if (!ok) {
      return false;
    }

    await this.refreshVideos();
    return true;
  }

  public async abortLiveUpload(sourcePath?: string): Promise<void> {
    if (sourcePath) {
      await this.liveUploader.abortSession(sourcePath);
      return;
    }
    await this.liveUploader.abortAll();
  }

  public async putFile(
    file: string,
    rate = -1,
    progressCallback: (progress: number) => void = () => {},
    metadata?: Metadata,
  ): Promise<void> {
    if (!(await this.ready()) || !this.write) {
      throw new Error('SMB remote client is not ready for upload');
    }

    const baseName = path.basename(file);
    const uploaderDir = this.buildUploaderDir(metadata);
    const targetDir = path.join(this.remotePath, uploaderDir);
    const finalMp4Path = path.join(targetDir, baseName);
    const partMp4Path = `${finalMp4Path}.${Date.now()}.part`;

    console.info('[SmbRemoteClient] Uploading', file, 'to', finalMp4Path);

    try {
      await copyFileWithProgress(
        file,
        partMp4Path,
        rate,
        progressCallback,
        this.createTransferThrottleControl(true),
      );
      await fs.promises.rename(partMp4Path, finalMp4Path);
    } catch (err) {
      await fs.promises.unlink(partMp4Path).catch(() => {});
      throw err;
    }

    if (metadata) {
      const jsonPath = path.join(
        targetDir,
        `${path.basename(baseName, '.mp4')}.json`,
      );
      const partJsonPath = `${jsonPath}.${Date.now()}.part`;
      await fs.promises.writeFile(
        partJsonPath,
        JSON.stringify(metadata, null, 2),
        'utf-8',
      );
      await fs.promises.rename(partJsonPath, jsonPath);
    }

    await this.refreshVideos();
  }

  public async postVideo(): Promise<void> {
    // Metadata sidecar is written atomically at the end of putFile().
  }

  public async getAsFile(
    key: string,
    sourcePath: string,
    dir: string,
    progressCallback: (progress: number) => void = () => {},
  ): Promise<void> {
    const entry = this.resolveEntry(key) || this.resolveEntryByPath(sourcePath);
    const remoteSource = entry ? entry.mp4Path : sourcePath;

    // Prefer local view cache if available so explicit saves to disk are instant.
    const cacheKey = entry ? entry.remoteKey : key;
    const cachedPath = await getSharedViewCache().getCachedFilePath(cacheKey);
    const actualSource = cachedPath || remoteSource;

    const destFile = path.join(dir, path.basename(key));
    const partDest = `${destFile}.${Date.now()}.part`;

    try {
      await copyFileWithProgress(
        actualSource,
        partDest,
        -1,
        progressCallback,
        this.createTransferThrottleControl(),
      );
      await fs.promises.rename(partDest, destFile);
    } catch (err) {
      await fs.promises.unlink(partDest).catch(() => {});
      throw err;
    }
  }

  /**
   * Resolve playable path for a remote SMB video:
   * - If present in local view cache, returns cached local file path immediately.
   * - Otherwise returns SMB path for immediate streaming and caches in background.
   */
  public async resolvePlaybackSource(video: RendererVideo): Promise<string> {
    const cfg = getCloudConfig();
    const cacheKey = video.remoteKey || video.videoName;
    const entry =
      this.resolveEntry(cacheKey) || this.resolveEntryByPath(video.videoSource);
    const preferredRemoteSource = entry?.m3u8Path || video.videoSource;

    if (!cfg.remoteCacheEnabled || video.live) {
      return preferredRemoteSource;
    }

    const viewCache = getSharedViewCache();
    const cached = await viewCache.getCachedFilePath(cacheKey);
    if (cached) {
      return cached;
    }

    // Stream immediately from SMB (via byte-range HLS manifest when present)
    // while caching the MP4 locally in the background.
    viewCache
      .ensureCached(cacheKey, async (partPath) => {
        await copyFileWithProgress(
          video.videoSource,
          partPath,
          -1,
          () => {},
          this.createTransferThrottleControl(),
        );
      })
      .then((savedPath) => {
        console.info(
          '[SmbRemoteClient] Cached viewed video locally:',
          savedPath,
        );
      })
      .catch((err) => {
        console.warn(
          '[SmbRemoteClient] Background view cache failed:',
          cacheKey,
          String(err),
        );
      });

    return preferredRemoteSource;
  }

  private resolveEntry(identifier: string): SmbDiscoveredEntry | undefined {
    const direct = this.knownEntries.get(identifier);
    if (direct) return direct;

    for (const entry of this.knownEntries.values()) {
      const name = path.basename(entry.mp4Path, '.mp4');
      if (name === identifier) {
        return entry;
      }
    }

    return undefined;
  }

  private resolveEntryByPath(
    targetPath: string,
  ): SmbDiscoveredEntry | undefined {
    for (const entry of this.knownEntries.values()) {
      if (entry.mp4Path === targetPath) {
        return entry;
      }
    }
    return undefined;
  }

  public async deleteVideos(videoIdentifiers: string[]): Promise<string[]> {
    if (!this.del) {
      throw new Error('No delete permission on SMB share');
    }

    const succeededIds: string[] = [];

    for (const id of videoIdentifiers) {
      const entry = this.resolveEntry(id);
      if (!entry) continue;

      try {
        await fs.promises.unlink(entry.mp4Path);
        await fs.promises.unlink(entry.jsonPath).catch(() => {});
        if (entry.m3u8Path) {
          await fs.promises.unlink(entry.m3u8Path).catch(() => {});
        }
        this.knownEntries.delete(entry.remoteKey);
        this.metadataCache.delete(entry.remoteKey);
        succeededIds.push(id);
      } catch (err) {
        console.error('[SmbRemoteClient] Failed deleting:', entry.mp4Path, err);
      }
    }

    if (succeededIds.length > 0) {
      await this.metadataCache.save();
      await this.refreshVideos();
    }

    return succeededIds;
  }

  public async protectVideos(
    videoIdentifiers: string[],
    protect: boolean,
  ): Promise<string[]> {
    if (!this.write) {
      throw new Error('No write permission on SMB share');
    }

    const succeededIds: string[] = [];

    for (const id of videoIdentifiers) {
      const entry = this.resolveEntry(id);
      if (!entry) continue;

      try {
        const raw = await fs.promises.readFile(entry.jsonPath, 'utf-8');
        const metadata = JSON.parse(raw) as Metadata;
        metadata.protected = protect;

        const partJson = `${entry.jsonPath}.${Date.now()}.part`;
        await fs.promises.writeFile(
          partJson,
          JSON.stringify(metadata, null, 2),
          'utf-8',
        );
        await fs.promises.rename(partJson, entry.jsonPath);

        const newStat = await fs.promises.stat(entry.jsonPath);
        entry.jsonVersion = `${newStat.mtimeMs}:${newStat.size}:${entry.mp4Size}`;
        this.metadataCache.set(entry.remoteKey, entry.jsonVersion, metadata);
        succeededIds.push(id);
      } catch (err) {
        console.error(
          '[SmbRemoteClient] Failed protecting:',
          entry.jsonPath,
          err,
        );
      }
    }

    if (succeededIds.length > 0) {
      await this.metadataCache.save();
      await this.refreshVideos();
    }

    return succeededIds;
  }

  public async tagVideos(
    videoIdentifiers: string[],
    tag: string,
  ): Promise<string[]> {
    if (!this.write) {
      throw new Error('No write permission on SMB share');
    }

    const trimmedTag = tag && /\S/.test(tag) ? tag : undefined;
    const succeededIds: string[] = [];

    for (const id of videoIdentifiers) {
      const entry = this.resolveEntry(id);
      if (!entry) continue;

      try {
        const raw = await fs.promises.readFile(entry.jsonPath, 'utf-8');
        const metadata = JSON.parse(raw) as Metadata;
        metadata.tag = trimmedTag;

        const partJson = `${entry.jsonPath}.${Date.now()}.part`;
        await fs.promises.writeFile(
          partJson,
          JSON.stringify(metadata, null, 2),
          'utf-8',
        );
        await fs.promises.rename(partJson, entry.jsonPath);

        const newStat = await fs.promises.stat(entry.jsonPath);
        entry.jsonVersion = `${newStat.mtimeMs}:${newStat.size}:${entry.mp4Size}`;
        this.metadataCache.set(entry.remoteKey, entry.jsonVersion, metadata);
        succeededIds.push(id);
      } catch (err) {
        console.error('[SmbRemoteClient] Failed tagging:', entry.jsonPath, err);
      }
    }

    if (succeededIds.length > 0) {
      await this.metadataCache.save();
      await this.refreshVideos();
    }

    return succeededIds;
  }
}
