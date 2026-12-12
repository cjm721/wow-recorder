import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

export type RemoteCacheIndexEntry = {
  cacheKey: string;
  fileName: string;
  size: number;
  lastAccessedAt: number;
};

type RemoteCacheIndex = Record<string, RemoteCacheIndexEntry>;

/**
 * Bounded LRU local cache for viewed remote videos.
 * Ensures any remote video viewed by the user is cached on local disk so
 * subsequent plays, scrubs, and viewpoint switches read locally.
 */
export default class RemoteCacheManager {
  private index: RemoteCacheIndex = {};
  private loaded = false;
  private inFlight = new Map<string, Promise<string>>();
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly getCacheDir: () => string,
    private readonly getMaxBytes: () => number,
  ) {}

  private getIndexPath(): string {
    return path.join(this.getCacheDir(), 'cache-index.json');
  }

  public static buildCacheFileName(cacheKey: string): string {
    const hash = crypto
      .createHash('sha256')
      .update(cacheKey)
      .digest('hex')
      .slice(0, 16);
    const base = path
      .basename(cacheKey, '.mp4')
      .replace(/[^a-zA-Z0-9._ -]/g, '_')
      .slice(0, 80);
    return `${hash}-${base || 'video'}.mp4`;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) {
      return;
    }

    try {
      const raw = await fs.promises.readFile(this.getIndexPath(), 'utf-8');
      const parsed = JSON.parse(raw) as RemoteCacheIndex;
      if (parsed && typeof parsed === 'object') {
        this.index = parsed;
      }
    } catch {
      this.index = {};
    }

    this.loaded = true;
  }

  /**
   * Reset in-memory index state (e.g., if cache directory setting changed).
   */
  public resetLoadedState(): void {
    this.loaded = false;
    this.index = {};
  }

  private persistIndex(): Promise<void> {
    this.writeChain = this.writeChain
      .then(async () => {
        const dir = this.getCacheDir();
        await fs.promises.mkdir(dir, { recursive: true });
        const indexPath = this.getIndexPath();
        const tmpPath = `${indexPath}.part`;
        await fs.promises.writeFile(
          tmpPath,
          JSON.stringify(this.index, null, 2),
          'utf-8',
        );
        await fs.promises.rename(tmpPath, indexPath);
      })
      .catch((err) => {
        console.warn('[RemoteCacheManager] Failed saving cache index:', err);
      });

    return this.writeChain;
  }

  /**
   * Return the cached local MP4 path if present on disk, updating LRU access time.
   */
  public async getCachedFilePath(cacheKey: string): Promise<string | null> {
    await this.ensureLoaded();

    const entry = this.index[cacheKey];
    const candidateFileName =
      entry?.fileName || RemoteCacheManager.buildCacheFileName(cacheKey);
    const fullPath = path.join(this.getCacheDir(), candidateFileName);

    try {
      const stats = await fs.promises.stat(fullPath);

      if (!entry) {
        this.index[cacheKey] = {
          cacheKey,
          fileName: candidateFileName,
          size: stats.size,
          lastAccessedAt: Date.now(),
        };
      } else {
        entry.size = stats.size;
        entry.lastAccessedAt = Date.now();
      }

      await this.persistIndex();
      return fullPath;
    } catch {
      if (entry) {
        delete this.index[cacheKey];
        await this.persistIndex();
      }
      return null;
    }
  }

  /**
   * Ensure a remote video is cached locally. Concurrent calls for the same key
   * share the same in-flight download promise.
   */
  public async ensureCached(
    cacheKey: string,
    writer: (partFilePath: string) => Promise<void>,
  ): Promise<string> {
    const existing = await this.getCachedFilePath(cacheKey);
    if (existing) {
      return existing;
    }

    const active = this.inFlight.get(cacheKey);
    if (active) {
      return active;
    }

    const job = (async () => {
      const cacheDir = this.getCacheDir();
      await fs.promises.mkdir(cacheDir, { recursive: true });

      const fileName = RemoteCacheManager.buildCacheFileName(cacheKey);
      const finalPath = path.join(cacheDir, fileName);
      const partPath = `${finalPath}.${Date.now()}.part`;

      try {
        await writer(partPath);
        await fs.promises.rename(partPath, finalPath);
        const stats = await fs.promises.stat(finalPath);

        await this.ensureLoaded();
        this.index[cacheKey] = {
          cacheKey,
          fileName,
          size: stats.size,
          lastAccessedAt: Date.now(),
        };

        await this.evictIfNeeded(cacheKey);
        await this.persistIndex();
        return finalPath;
      } catch (err) {
        await fs.promises.unlink(partPath).catch(() => {});
        throw err;
      } finally {
        this.inFlight.delete(cacheKey);
      }
    })();

    this.inFlight.set(cacheKey, job);
    return job;
  }

  /**
   * Evict least-recently-viewed cached videos until total usage is <= 95% of maxBytes.
   */
  public async evictIfNeeded(pinnedCacheKey?: string): Promise<void> {
    const maxBytes = this.getMaxBytes();
    if (maxBytes <= 0) {
      return;
    }

    await this.ensureLoaded();

    const entries = Object.values(this.index);
    let totalBytes = entries.reduce((sum, e) => sum + e.size, 0);

    if (totalBytes <= maxBytes) {
      return;
    }

    const targetBytes = maxBytes * 0.95;
    const sorted = entries
      .filter((e) => e.cacheKey !== pinnedCacheKey)
      .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);

    for (let i = 0; i < sorted.length && totalBytes > targetBytes; i++) {
      const victim = sorted[i];
      const victimPath = path.join(this.getCacheDir(), victim.fileName);

      try {
        await fs.promises.unlink(victimPath);
      } catch {
        // Ignore if already removed externally.
      }

      delete this.index[victim.cacheKey];
      totalBytes -= victim.size;
    }
  }

  public async getUsage(): Promise<number> {
    await this.ensureLoaded();
    let total = 0;

    for (const entry of Object.values(this.index)) {
      const fullPath = path.join(this.getCacheDir(), entry.fileName);
      try {
        const stats = await fs.promises.stat(fullPath);
        total += stats.size;
      } catch {
        // Missing file will be cleaned up on next access.
      }
    }

    return total;
  }

  public async clearCache(): Promise<void> {
    await this.ensureLoaded();
    const entries = Object.values(this.index);

    await Promise.all(
      entries.map((entry) =>
        fs.promises
          .unlink(path.join(this.getCacheDir(), entry.fileName))
          .catch(() => {}),
      ),
    );

    this.index = {};
    await this.persistIndex();
  }
}
