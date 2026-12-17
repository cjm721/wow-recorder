import fs from 'fs';
import path from 'path';
import { Metadata } from 'main/types';

export type RemoteMetadataCacheEntry = {
  version: string;
  metadata: Metadata;
};

type CacheFileShape = Record<string, RemoteMetadataCacheEntry>;

/**
 * Persistent client-side metadata cache for remote providers without a central
 * database (e.g. SMB shares and S3 buckets). Avoids re-reading unchanged sidecar
 * JSON files on every refresh and eliminates concurrent index write races.
 */
export default class RemoteMetadataCache {
  private entries: CacheFileShape = {};
  private loaded = false;
  private saveQueue: Promise<void> = Promise.resolve();

  constructor(private readonly cacheFilePath: string) {}

  public async load(): Promise<void> {
    if (this.loaded) {
      return;
    }

    try {
      const raw = await fs.promises.readFile(this.cacheFilePath, 'utf-8');
      const parsed = JSON.parse(raw) as CacheFileShape;
      if (parsed && typeof parsed === 'object') {
        this.entries = parsed;
      }
    } catch {
      this.entries = {};
    }

    this.loaded = true;
  }

  public save(): Promise<void> {
    const runSave = async () => {
      const dir = path.dirname(this.cacheFilePath);
      await fs.promises.mkdir(dir, { recursive: true });

      const uniqueSuffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
      const tmpPath = `${this.cacheFilePath}.${uniqueSuffix}.part`;
      await fs.promises.writeFile(
        tmpPath,
        JSON.stringify(this.entries, null, 2),
        'utf-8',
      );
      await fs.promises.rename(tmpPath, this.cacheFilePath);
    };

    const next = this.saveQueue.then(runSave, runSave);
    this.saveQueue = next.catch(() => {});
    return next;
  }

  /**
   * Compare remote directory/bucket entries against cached versions.
   * Prunes keys that no longer exist remotely and returns cached hits + delta keys.
   */
  public reconcile(remoteItems: Array<{ key: string; version: string }>): {
    cached: Map<string, Metadata>;
    missing: string[];
    pruned: boolean;
  } {
    const remoteKeys = new Set(remoteItems.map((item) => item.key));
    let pruned = false;

    Object.keys(this.entries).forEach((existingKey) => {
      if (!remoteKeys.has(existingKey)) {
        delete this.entries[existingKey];
        pruned = true;
      }
    });

    const cached = new Map<string, Metadata>();
    const missing: string[] = [];

    remoteItems.forEach(({ key, version }) => {
      const entry = this.entries[key];
      if (entry && entry.version === version) {
        cached.set(key, entry.metadata);
      } else {
        missing.push(key);
      }
    });

    return { cached, missing, pruned };
  }

  public set(key: string, version: string, metadata: Metadata): void {
    this.entries[key] = { version, metadata };
  }

  public delete(key: string): void {
    delete this.entries[key];
  }
}
