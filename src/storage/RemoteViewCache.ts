import { app } from 'electron';
import path from 'path';
import { getCloudConfig } from 'utils/configUtils';
import RemoteCacheManager from './RemoteCacheManager';

let sharedViewCache: RemoteCacheManager | null = null;

/**
 * Shared LRU view cache across all remote providers.
 */
export function getSharedViewCache(): RemoteCacheManager {
  if (!sharedViewCache) {
    const userDataDir = app?.getPath ? app.getPath('userData') : process.cwd();
    sharedViewCache = new RemoteCacheManager(
      () => {
        const cfg = getCloudConfig();
        return cfg.remoteCachePath || path.join(userDataDir, 'remote-cache');
      },
      () => {
        const cfg = getCloudConfig();
        return cfg.remoteCacheMaxStorage * 1024 ** 3;
      },
    );
  }
  return sharedViewCache;
}
