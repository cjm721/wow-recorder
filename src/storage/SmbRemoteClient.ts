import fs from 'fs';
import path from 'path';
import { app, powerMonitor } from 'electron';
import { CloudStatus, Metadata, RendererVideo } from 'main/types';
import { convertKoreanVideoCategory } from 'main/util';
import { send } from 'main/main';
import { getCloudConfig } from 'utils/configUtils';
import RemoteStorageProvider from './RemoteStorageProvider';
import RemoteMetadataCache from './RemoteMetadataCache';
import { getSharedViewCache } from './RemoteViewCache';

type SmbDiscoveredEntry = {
  remoteKey: string;
  mp4Path: string;
  jsonPath: string;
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

const isIgnoredEntry = (name: string) =>
  IGNORED_NAMES.has(name) ||
  name.startsWith('.Trash') ||
  name.startsWith('.wcr-probe-') ||
  name.endsWith('.part');

const sanitizePathSegment = (value: string) =>
  value.replace(/[<>:"/\\|?*]/g, '_').trim() || 'unknown';

/**
 * Stream/copy a file in chunks with optional MB/s rate limiting and progress callback.
 */
export const copyFileWithProgress = async (
  src: string,
  dest: string,
  rateMbps = -1,
  progressCallback: (progress: number) => void = () => {},
): Promise<void> => {
  const stats = await fs.promises.stat(src);
  const totalBytes = stats.size;
  const chunkSize = 1024 * 1024; // 1 MB chunks
  const rateBytesPerSec = rateMbps > 0 ? rateMbps * 1024 * 1024 : 0;

  await fs.promises.mkdir(path.dirname(dest), { recursive: true });

  const readHandle = await fs.promises.open(src, 'r');
  const writeHandle = await fs.promises.open(dest, 'w');

  try {
    const buffer = Buffer.allocUnsafe(chunkSize);
    let offset = 0;
    let lastReportedPct = -1;

    while (offset < totalBytes) {
      const chunkStart = Date.now();
      const { bytesRead } = await readHandle.read(buffer, 0, chunkSize, offset);

      if (bytesRead === 0) {
        break;
      }

      await writeHandle.write(buffer, 0, bytesRead, offset);
      offset += bytesRead;

      const pct =
        totalBytes > 0
          ? Math.min(100, Math.round((100 * offset) / totalBytes))
          : 100;

      if (pct !== lastReportedPct) {
        progressCallback(pct);
        lastReportedPct = pct;
      }

      if (rateBytesPerSec > 0) {
        const expectedMs = (bytesRead / rateBytesPerSec) * 1000;
        const elapsedMs = Date.now() - chunkStart;
        if (expectedMs > elapsedMs) {
          await new Promise((resolve) =>
            setTimeout(resolve, expectedMs - elapsedMs),
          );
        }
      }
    }

    if (totalBytes === 0) {
      progressCallback(100);
    }
  } finally {
    await readHandle.close();
    await writeHandle.close();
  }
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
  private storageLimitEnabled = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private watchDebounceTimer: NodeJS.Timeout | null = null;
  private watchRearmTimer: NodeJS.Timeout | null = null;
  private shareWatcher: fs.FSWatcher | null = null;
  private refreshInFlight: Promise<void> | null = null;
  private refreshQueued = false;
  private lastError: string | undefined;
  private configureSeq = 0;

  /**
   * Maps remoteKey (or videoName fallback) -> full path for quick mutations.
   */
  private knownEntries = new Map<string, SmbDiscoveredEntry>();

  private metadataCache: RemoteMetadataCache;

  private constructor() {
    console.info('[SmbRemoteClient] Creating SMB remote client');
    const userDataDir = app?.getPath ? app.getPath('userData') : process.cwd();

    this.metadataCache = new RemoteMetadataCache(
      path.join(userDataDir, 'smb-metadata-cache.json'),
    );

    powerMonitor?.on?.('resume', () => {
      if (!this.enabled) return;
      console.info('[SmbRemoteClient] System resumed, refreshing SMB share');
      this.startWatching();
      void this.refreshVideos();
    });
  }

  public async ready(): Promise<boolean> {
    return this.enabled && this.authenticated && this.authorized;
  }

  public dispose(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }

    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }

    if (this.watchDebounceTimer) {
      clearTimeout(this.watchDebounceTimer);
      this.watchDebounceTimer = null;
    }

    if (this.watchRearmTimer) {
      clearTimeout(this.watchRearmTimer);
      this.watchRearmTimer = null;
    }

    if (this.shareWatcher) {
      this.shareWatcher.close();
      this.shareWatcher = null;
    }

    this.enabled = false;
    this.authenticated = false;
    this.authorized = false;
    this.read = false;
    this.write = false;
    this.del = false;
    this.usage = 0;
    this.limit = 0;
    this.lastError = undefined;
    this.refreshQueued = false;
    this.knownEntries.clear();
  }

  public async configure(): Promise<void> {
    const seq = ++this.configureSeq;
    console.info('[SmbRemoteClient] Configuring SMB remote client');
    this.dispose();

    const cfg = getCloudConfig();
    this.enabled = cfg.cloudStorage && cfg.cloudProvider === 'smb';
    this.remotePath = cfg.smbRemotePath.trim();
    this.clientId = cfg.remoteClientId;
    this.storageLimitEnabled = cfg.smbStorageLimit;
    this.limit = cfg.smbStorageLimit ? cfg.smbMaxStorage * 1024 ** 3 : 0;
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
    const probe = await this.probeShareWithTimeout(this.remotePath, 10000);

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

    // Optional fallback safety-net poll (0 = pure CHANGE_NOTIFY).
    if (cfg.remotePollIntervalSec > 0) {
      const pollMs = Math.max(15, cfg.remotePollIntervalSec) * 1000;
      this.pollTimer = setInterval(() => {
        this.refreshVideos().catch((err) =>
          console.warn('[SmbRemoteClient] Poll refresh failed:', String(err)),
        );
      }, pollMs);
    }
  }

  private async probeShareWithTimeout(
    targetPath: string,
    timeoutMs: number,
  ): Promise<{
    readable: boolean;
    writable: boolean;
    error?: string;
  }> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.probeShare(targetPath),
        new Promise<{
          readable: false;
          writable: false;
          error: string;
        }>((resolve) => {
          timer = setTimeout(() => {
            resolve({
              readable: false,
              writable: false,
              error: `SMB share check timed out after ${Math.round(timeoutMs / 1000)}s`,
            });
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private startWatching(): void {
    if (this.shareWatcher) {
      this.shareWatcher.close();
      this.shareWatcher = null;
    }

    if (!this.enabled || !this.remotePath) {
      return;
    }

    try {
      console.info(
        '[SmbRemoteClient] Starting SMB CHANGE_NOTIFY watcher on:',
        this.remotePath,
      );

      this.shareWatcher = fs.watch(
        this.remotePath,
        { recursive: true },
        (_eventType, filename) => {
          const rel = filename ? String(filename) : '';
          if (rel) {
            const parts = rel.split(/[\\/]/);
            if (parts.some((p) => isIgnoredEntry(p))) {
              return;
            }
          }

          if (this.watchDebounceTimer) {
            clearTimeout(this.watchDebounceTimer);
          }

          this.watchDebounceTimer = setTimeout(() => {
            console.info(
              '[SmbRemoteClient] SMB change detected, refreshing:',
              rel || '(root)',
            );
            this.refreshVideos().catch((err) =>
              console.warn(
                '[SmbRemoteClient] Watch refresh failed:',
                String(err),
              ),
            );
          }, 1000);
        },
      );

      this.shareWatcher.on('error', (err) => {
        console.warn(
          '[SmbRemoteClient] CHANGE_NOTIFY watcher error, will re-arm:',
          String(err),
        );
        if (this.shareWatcher) {
          this.shareWatcher.close();
          this.shareWatcher = null;
        }
        if (this.enabled && !this.watchRearmTimer) {
          this.watchRearmTimer = setTimeout(() => {
            this.watchRearmTimer = null;
            this.startWatching();
          }, 10000);
        }
      });
    } catch (err) {
      console.warn(
        '[SmbRemoteClient] Failed starting CHANGE_NOTIFY watcher:',
        String(err),
      );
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

  private async probeShare(targetPath: string): Promise<{
    readable: boolean;
    writable: boolean;
    error?: string;
  }> {
    try {
      const stats = await fs.promises.stat(targetPath);
      if (!stats.isDirectory()) {
        return {
          readable: false,
          writable: false,
          error: 'Configured path is not a directory',
        };
      }

      await fs.promises.readdir(targetPath);
    } catch (error) {
      return {
        readable: false,
        writable: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }

    // Verify real write+delete permission by touching and removing a hidden probe.
    const probeFile = path.join(
      targetPath,
      `.wcr-probe-${this.clientId || 'test'}-${Date.now()}`,
    );

    try {
      await fs.promises.writeFile(probeFile, 'ok', 'utf-8');
      await fs.promises.unlink(probeFile);
      return { readable: true, writable: true };
    } catch {
      return { readable: true, writable: false };
    }
  }

  public async refreshStatus(): Promise<void> {
    const status: CloudStatus = {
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
    };

    const rdy = await this.ready();

    if (!rdy) {
      send('setCloudVideos', []);
    }

    send('updateCloudStatus', status);
  }

  public async refreshVideos(): Promise<void> {
    if (this.refreshInFlight) {
      this.refreshQueued = true;
      return this.refreshInFlight;
    }

    this.refreshInFlight = (async () => {
      try {
        const videos = await this.getVideos();
        send('setCloudVideos', videos);
        await this.refreshStatus();
      } finally {
        this.refreshInFlight = null;
        if (this.refreshQueued) {
          this.refreshQueued = false;
          void this.refreshVideos();
        }
      }
    })();

    return this.refreshInFlight;
  }

  private async getVideos(): Promise<RendererVideo[]> {
    const rdy = await this.ready();
    if (!rdy) {
      return [];
    }

    const entries = await this.discoverEntries();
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
      }
    }

    if (cacheDirty) {
      await this.metadataCache.save();
    }

    const rendererVideos: RendererVideo[] = [];

    entries.forEach((entry) => {
      const metadata = cached.get(entry.remoteKey);
      if (!metadata || metadata.delete) {
        return;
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

    console.info(
      '[SmbRemoteClient] Loaded',
      rendererVideos.length,
      'videos from SMB share',
    );

    return rendererVideos;
  }

  /**
   * Discover MP4 + JSON pairs in the SMB root and 1-level uploader subfolders
   * using bounded concurrency to avoid sequential stat bottlenecks.
   */
  private async discoverEntries(): Promise<SmbDiscoveredEntry[]> {
    const candidateDirs: Array<{ dir: string; prefix: string }> = [
      { dir: this.remotePath, prefix: '' },
    ];

    try {
      const rootDirents = await fs.promises.readdir(this.remotePath, {
        withFileTypes: true,
      });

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
          candidateDirs.push({
            dir: path.join(this.remotePath, dirent.name),
            prefix: dirent.name,
          });
        }
      }
    } catch (error) {
      console.error('[SmbRemoteClient] Failed listing root share:', error);
      return [];
    }

    console.info(
      '[SmbRemoteClient] Scanning',
      candidateDirs.length,
      'share folder(s)',
    );

    const rawPairs: Array<{
      remoteKey: string;
      mp4Path: string;
      jsonPath: string;
    }> = [];

    for (const { dir, prefix } of candidateDirs) {
      try {
        const names = await fs.promises.readdir(dir);
        const nameSet = new Set(names);

        names.forEach((name) => {
          if (isIgnoredEntry(name) || !name.endsWith('.mp4')) {
            return;
          }

          const base = name.slice(0, -4);
          const jsonName = `${base}.json`;
          if (!nameSet.has(jsonName)) {
            return;
          }

          const remoteKey = prefix ? `${prefix}/${name}` : name;
          rawPairs.push({
            remoteKey,
            mp4Path: path.join(dir, name),
            jsonPath: path.join(dir, jsonName),
          });
        });
      } catch (err) {
        console.warn('[SmbRemoteClient] Failed reading dir:', dir, String(err));
      }
    }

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

  private buildUploaderDir(metadata?: Metadata): string {
    const playerName = metadata?.player?._name
      ? sanitizePathSegment(metadata.player._name)
      : 'player';
    const shortId = sanitizePathSegment(this.clientId || 'default');
    return `${playerName}-${shortId}`;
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
      await copyFileWithProgress(file, partMp4Path, rate, progressCallback);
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

    await this.runHousekeeping();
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
      await copyFileWithProgress(actualSource, partDest, -1, progressCallback);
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

    if (!cfg.remoteCacheEnabled) {
      return video.videoSource;
    }

    const viewCache = getSharedViewCache();
    const cached = await viewCache.getCachedFilePath(cacheKey);
    if (cached) {
      return cached;
    }

    // Stream immediately from SMB while caching locally in the background.
    viewCache
      .ensureCached(cacheKey, async (partPath) => {
        await copyFileWithProgress(video.videoSource, partPath, -1);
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

    return video.videoSource;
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

  public async deleteVideos(videoIdentifiers: string[]): Promise<void> {
    if (!this.del) {
      throw new Error('No delete permission on SMB share');
    }

    const removedNames: string[] = [];

    for (const id of videoIdentifiers) {
      const entry = this.resolveEntry(id);
      if (!entry) continue;

      try {
        await fs.promises.unlink(entry.mp4Path);
        await fs.promises.unlink(entry.jsonPath).catch(() => {});
        this.knownEntries.delete(entry.remoteKey);
        this.metadataCache.delete(entry.remoteKey);
        removedNames.push(path.basename(entry.mp4Path, '.mp4'));
      } catch (err) {
        console.error('[SmbRemoteClient] Failed deleting:', entry.mp4Path, err);
      }
    }

    if (removedNames.length > 0) {
      await this.metadataCache.save();
      await this.refreshVideos();
    }
  }

  public async protectVideos(
    videoIdentifiers: string[],
    protect: boolean,
  ): Promise<void> {
    if (!this.write) {
      throw new Error('No write permission on SMB share');
    }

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
      } catch (err) {
        console.error(
          '[SmbRemoteClient] Failed protecting:',
          entry.jsonPath,
          err,
        );
      }
    }

    await this.metadataCache.save();
    await this.refreshVideos();
  }

  public async tagVideos(
    videoIdentifiers: string[],
    tag: string,
  ): Promise<void> {
    if (!this.write) {
      throw new Error('No write permission on SMB share');
    }

    const trimmedTag = tag && /\S/.test(tag) ? tag : undefined;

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
      } catch (err) {
        console.error('[SmbRemoteClient] Failed tagging:', entry.jsonPath, err);
      }
    }

    await this.metadataCache.save();
    await this.refreshVideos();
  }

  private async runHousekeeping(): Promise<void> {
    if (!this.storageLimitEnabled || this.limit <= 0) {
      return;
    }

    const entries = await this.discoverEntries();
    const totalBytes = entries.reduce((sum, e) => sum + e.mp4Size, 0);

    if (totalBytes <= this.limit) {
      return;
    }

    const bytesToFree = totalBytes - this.limit * 0.95;
    let freed = 0;

    const oldestFirst = [...entries].sort(
      (a, b) => a.mp4MtimeMs - b.mp4MtimeMs,
    );

    for (const entry of oldestFirst) {
      if (freed >= bytesToFree) {
        break;
      }

      try {
        const raw = await fs.promises.readFile(entry.jsonPath, 'utf-8');
        const metadata = JSON.parse(raw) as Metadata;
        if (metadata.protected) {
          continue;
        }

        await fs.promises.unlink(entry.mp4Path);
        await fs.promises.unlink(entry.jsonPath).catch(() => {});
        this.metadataCache.delete(entry.remoteKey);
        freed += entry.mp4Size;
      } catch (err) {
        console.warn(
          '[SmbRemoteClient] Housekeeping skipped entry:',
          entry.remoteKey,
          String(err),
        );
      }
    }

    if (freed > 0) {
      await this.metadataCache.save();
    }
  }
}
