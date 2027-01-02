import childProcess, { ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import {
  CloudStatus,
  Flavour,
  Metadata,
  RendererVideo,
} from '../../main/types';
import { VideoCategory } from '../../types/VideoCategory';
import RemoteCacheManager from '../../storage/RemoteCacheManager';
import RemoteMetadataCache from '../../storage/RemoteMetadataCache';
import SmbRemoteClient, {
  copyFileWithProgress,
} from '../../storage/SmbRemoteClient';
import { parseVodRequestPath } from '../../main/vodUrlUtils';

const tempDirs: string[] = [];

const makeTempDir = async (prefix: string) => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const makeSampleMetadata = (
  playerName: string,
  guid: string,
  overrides: Partial<Metadata> = {},
): Metadata => ({
  category: VideoCategory.Raids,
  duration: 120,
  start: 1734031729000,
  result: true,
  flavour: Flavour.Retail,
  encounterID: 2922,
  encounterName: 'Queen Ansurek',
  difficultyID: 16,
  difficulty: 'M',
  player: {
    _GUID: guid,
    _name: playerName,
    _realm: 'Illidan',
    _specID: 264,
  },
  combatants: [],
  overrun: 0,
  uniqueHash: 'hash-boss-pull-1',
  ...overrides,
});

const sentMessages: Array<{ channel: string; args: unknown[] }> = [];
let mockUserDataDir = '';
let mockCloudConfig: Record<string, unknown> = {};

jest.mock('electron', () => ({
  app: {
    getPath: jest.fn(() => mockUserDataDir),
    getAppPath: jest.fn(() => process.cwd()),
    isPackaged: false,
  },
  ipcMain: {
    on: jest.fn(),
    handle: jest.fn(),
  },
  powerMonitor: {
    on: jest.fn(),
  },
  clipboard: {
    writeText: jest.fn(),
  },
}));

jest.mock('../../main/main', () => ({
  send: jest.fn((channel: string, ...args: unknown[]) => {
    sentMessages.push({ channel, args });
  }),
}));

jest.mock('../../utils/configUtils', () => ({
  getCloudConfig: jest.fn(() => mockCloudConfig),
}));

jest.mock('../../main/util', () => ({
  convertKoreanVideoCategory: jest.fn(),
}));

afterAll(async () => {
  await Promise.all(
    tempDirs.map((d) =>
      fs.promises.rm(d, { recursive: true, force: true }).catch(() => {}),
    ),
  );
});

describe('RemoteCacheManager', () => {
  test('caches viewed files, deduplicates concurrent writes, and evicts LRU entries', async () => {
    const cacheDir = await makeTempDir('wcr-cache-');
    let maxBytes = 2500;
    const manager = new RemoteCacheManager(
      () => cacheDir,
      () => maxBytes,
    );

    let writerCalls = 0;
    const writePayload = (size: number) => async (partPath: string) => {
      writerCalls++;
      await fs.promises.writeFile(partPath, Buffer.alloc(size, 65));
    };

    // Concurrent ensureCached calls for the same key share one download.
    const [p1, p2] = await Promise.all([
      manager.ensureCached('player1/video1.mp4', writePayload(1000)),
      manager.ensureCached('player1/video1.mp4', writePayload(1000)),
    ]);

    expect(p1).toBe(p2);
    expect(writerCalls).toBe(1);
    expect(await manager.getCachedFilePath('player1/video1.mp4')).toBe(p1);

    await new Promise((r) => setTimeout(r, 10));
    await manager.ensureCached('player2/video2.mp4', writePayload(1000));

    await new Promise((r) => setTimeout(r, 10));
    // Touch video1 so video2 becomes least recently used.
    await manager.getCachedFilePath('player1/video1.mp4');

    await new Promise((r) => setTimeout(r, 10));
    // Adding video3 (1000 bytes) pushes total to 3000 > 2500 -> should evict video2.
    const p3 = await manager.ensureCached(
      'player3/video3.mp4',
      writePayload(1000),
    );

    expect(await manager.getCachedFilePath('player2/video2.mp4')).toBeNull();
    expect(await manager.getCachedFilePath('player1/video1.mp4')).toBe(p1);
    expect(await manager.getCachedFilePath('player3/video3.mp4')).toBe(p3);
    expect(await manager.getUsage()).toBe(2000);

    await manager.clearCache();
    expect(await manager.getUsage()).toBe(0);
    maxBytes = 0;
  });
});

describe('RemoteMetadataCache', () => {
  test('reconciles cached entries, detects version changes, and prunes deleted keys', async () => {
    const dir = await makeTempDir('wcr-meta-');
    const cacheFile = path.join(dir, 'meta-cache.json');
    const cache = new RemoteMetadataCache(cacheFile);
    await cache.load();

    const metaA = makeSampleMetadata('RaiderA', 'Player-1');
    cache.set('RaiderA/pull1.mp4', 'v1', metaA);
    cache.set(
      'RaiderB/deleted.mp4',
      'v1',
      makeSampleMetadata('RaiderB', 'Player-2'),
    );
    await cache.save();

    const cacheReloaded = new RemoteMetadataCache(cacheFile);
    await cacheReloaded.load();

    const result = cacheReloaded.reconcile([
      { key: 'RaiderA/pull1.mp4', version: 'v1' },
      { key: 'RaiderC/pull2.mp4', version: 'v1' },
    ]);

    expect(result.pruned).toBe(true);
    expect(result.cached.get('RaiderA/pull1.mp4')?.player?._name).toBe(
      'RaiderA',
    );
    expect(result.missing).toEqual(['RaiderC/pull2.mp4']);
  });
});

describe('SmbRemoteClient', () => {
  test('uploads into per-uploader subfolder, discovers multi-user videos, and caches viewed playback locally', async () => {
    const shareDir = await makeTempDir('wcr-smb-share-');
    const localSrcDir = await makeTempDir('wcr-local-src-');
    const cacheDir = await makeTempDir('wcr-view-cache-');
    mockUserDataDir = await makeTempDir('wcr-userdata-');

    mockCloudConfig = {
      cloudProvider: 'smb',
      cloudStorage: true,
      cloudUpload: true,
      cloudAccountName: '',
      cloudAccountPassword: '',
      cloudGuildName: '',
      smbRemotePath: shareDir,
      remotePollIntervalSec: 0,
      remoteCombatRateLimitMbps: 5,
      remoteCacheEnabled: true,
      remoteCachePath: cacheDir,
      remoteCacheMaxStorage: 10,
      remoteClientId: 'client01',
    };

    // Simulate another teammate's pre-existing upload on the share, plus NAS junk folder.
    await fs.promises.mkdir(path.join(shareDir, '@eaDir'), { recursive: true });
    const teammateDir = path.join(shareDir, 'Teammate-deadbeef');
    await fs.promises.mkdir(teammateDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(teammateDir, '2026-12-12 20-00-00 - Boss (Kill).mp4'),
      Buffer.alloc(2048, 7),
    );
    await fs.promises.writeFile(
      path.join(teammateDir, '2026-12-12 20-00-00 - Boss (Kill).json'),
      JSON.stringify(makeSampleMetadata('Teammate', 'Player-2222')),
    );

    const client = SmbRemoteClient.getInstance();
    await client.configure();
    expect(await client.ready()).toBe(true);

    // Upload a local recording with the exact same timestamp from local player.
    const localVideo = path.join(
      localSrcDir,
      '2026-12-12 20-00-00 - Boss (Kill).mp4',
    );
    await fs.promises.writeFile(localVideo, Buffer.alloc(1024, 9));
    const localMeta = makeSampleMetadata('MyChar', 'Player-1111');
    await client.putFile(localVideo, -1, undefined, localMeta);

    const uploadedFile = path.join(
      shareDir,
      'MyChar-Illidan',
      '2026-12-12 20-00-00 - Boss (Kill).mp4',
    );
    expect(fs.existsSync(uploadedFile)).toBe(true);

    // Inspect the last setCloudVideos payload pushed to frontend.
    const setVideosEvents = sentMessages.filter(
      (m) => m.channel === 'setCloudVideos',
    );
    const latestVideos = setVideosEvents[setVideosEvents.length - 1]
      .args[0] as RendererVideo[];

    expect(latestVideos).toHaveLength(2);
    expect(new Set(latestVideos.map((v) => v.uniqueId)).size).toBe(2);

    const teammateVideo = latestVideos.find(
      (v) => v.player?._name === 'Teammate',
    )!;
    expect(teammateVideo).toBeDefined();

    // First view returns the SMB path immediately and populates local view cache.
    const firstSource = await client.resolvePlaybackSource(teammateVideo);
    expect(firstSource).toBe(teammateVideo.videoSource);

    // Wait briefly for background cache write to complete, then second view hits local cache!
    await new Promise((r) => setTimeout(r, 150));
    const secondSource = await client.resolvePlaybackSource(teammateVideo);
    expect(secondSource.startsWith(cacheDir)).toBe(true);
    expect(fs.existsSync(secondSource)).toBe(true);

    // Protect & tag teammate video (including a missing ID to verify confirmed IDs).
    const protectedIds = await client.protectVideos(
      [teammateVideo.remoteKey!, 'missing-key'],
      true,
    );
    expect(protectedIds).toEqual([teammateVideo.remoteKey!]);
    const taggedIds = await client.tagVideos(
      [teammateVideo.remoteKey!, 'missing-key'],
      'phase-3-clean',
    );
    expect(taggedIds).toEqual([teammateVideo.remoteKey!]);
    const afterMutate = sentMessages
      .filter((m) => m.channel === 'setCloudVideos')
      .pop()!.args[0] as RendererVideo[];
    const updated = afterMutate.find((v) => v.player?._name === 'Teammate')!;
    expect(updated.isProtected).toBe(true);
    expect(updated.tag).toBe('phase-3-clean');

    // Download via getAsFile uses local cache / writes to target directory.
    const downloadDir = await makeTempDir('wcr-download-');
    await client.getAsFile(
      `${teammateVideo.videoName}.mp4`,
      teammateVideo.videoSource,
      downloadDir,
    );
    expect(
      fs.existsSync(path.join(downloadDir, `${teammateVideo.videoName}.mp4`)),
    ).toBe(true);

    // Delete own video and verify it is removed from share and list.
    const ownVideo = afterMutate.find((v) => v.player?._name === 'MyChar')!;
    const deletedIds = await client.deleteVideos([
      ownVideo.remoteKey!,
      'missing-key',
    ]);
    expect(deletedIds).toEqual([ownVideo.remoteKey!]);
    const afterDelete = sentMessages
      .filter((m) => m.channel === 'setCloudVideos')
      .pop()!.args[0] as RendererVideo[];
    expect(afterDelete).toHaveLength(1);
    expect(afterDelete[0].player?._name).toBe('Teammate');

    // Verify SMB CHANGE_NOTIFY (fs.watch) detects a newly added teammate video with poll=0.
    const lateDir = path.join(shareDir, 'LateRaider-cafe1234');
    await fs.promises.mkdir(lateDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(lateDir, '2026-12-12 20-05-00 - Boss (Kill).mp4'),
      Buffer.alloc(512, 3),
    );
    await fs.promises.writeFile(
      path.join(lateDir, '2026-12-12 20-05-00 - Boss (Kill).json'),
      JSON.stringify(makeSampleMetadata('LateRaider', 'Player-3333')),
    );

    await new Promise((r) => setTimeout(r, 1500));
    const afterWatch = sentMessages
      .filter((m) => m.channel === 'setCloudVideos')
      .pop()!.args[0] as RendererVideo[];
    expect(afterWatch.some((v) => v.player?._name === 'LateRaider')).toBe(true);

    client.dispose();
  }, 15000);

  test('discovers root-level videos alongside subfolders and probes empty/missing shares quickly', async () => {
    const shareDir = await makeTempDir('wcr-smb-root-');
    mockUserDataDir = await makeTempDir('wcr-userdata-root-');

    mockCloudConfig = {
      cloudProvider: 'smb',
      cloudStorage: true,
      cloudUpload: true,
      cloudAccountName: '',
      cloudAccountPassword: '',
      cloudGuildName: '',
      smbRemotePath: shareDir,
      remotePollIntervalSec: 0,
      remoteCombatRateLimitMbps: 5,
      remoteCacheEnabled: false,
      remoteCachePath: '',
      remoteCacheMaxStorage: 10,
      remoteClientId: 'client02',
    };

    // Root-level pair (like a host's existing recordings folder) + depth-1 subfolder pair.
    await fs.promises.writeFile(
      path.join(shareDir, '2026-12-12 19-00-00 - Boss (Wipe).mp4'),
      Buffer.alloc(1024, 1),
    );
    await fs.promises.writeFile(
      path.join(shareDir, '2026-12-12 19-00-00 - Boss (Wipe).json'),
      JSON.stringify(makeSampleMetadata('HostRaider', 'Player-0001')),
    );

    const subDir = path.join(shareDir, 'SubRaider-abcd1234');
    await fs.promises.mkdir(subDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(subDir, '2026-12-12 19-05-00 - Boss (Kill).mp4'),
      Buffer.alloc(2048, 2),
    );
    await fs.promises.writeFile(
      path.join(subDir, '2026-12-12 19-05-00 - Boss (Kill).json'),
      JSON.stringify(makeSampleMetadata('SubRaider', 'Player-0002')),
    );

    const client = SmbRemoteClient.getInstance();
    const okProbe = await client.testConnection(shareDir);
    expect(okProbe.ok).toBe(true);
    expect(okProbe.readable).toBe(true);
    expect(okProbe.writable).toBe(true);

    const missingProbe = await client.testConnection(
      path.join(shareDir, 'does-not-exist'),
    );
    expect(missingProbe.ok).toBe(false);
    expect(missingProbe.readable).toBe(false);

    sentMessages.length = 0;
    await client.configure();
    expect(await client.ready()).toBe(true);

    const setVideosEvents = sentMessages.filter(
      (m) => m.channel === 'setCloudVideos',
    );
    const loaded = setVideosEvents[setVideosEvents.length - 1]
      .args[0] as RendererVideo[];
    expect(loaded).toHaveLength(2);
    expect(loaded.map((v) => v.player?._name).sort()).toEqual([
      'HostRaider',
      'SubRaider',
    ]);

    const statusUpdates = sentMessages
      .filter((m) => m.channel === 'updateCloudStatus')
      .map(
        (m) =>
          m.args[0] as {
            loading?: boolean;
            loadingProgress?: number;
          },
      );
    expect(statusUpdates.some((s) => s.loading === true)).toBe(true);
    expect(statusUpdates[statusUpdates.length - 1].loading).toBe(false);

    // When player._realm is absent (e.g. manual recording), fall back to remoteClientId.
    const fallbackSrc = path.join(shareDir, 'manual-src.mp4');
    await fs.promises.writeFile(fallbackSrc, Buffer.alloc(512, 4));
    const noRealmMeta = makeSampleMetadata('NoRealm', 'Player-0003', {
      player: { _GUID: 'Player-0003', _name: 'NoRealm' },
    });
    await client.putFile(fallbackSrc, -1, undefined, noRealmMeta);
    expect(
      fs.existsSync(path.join(shareDir, 'NoRealm-client02', 'manual-src.mp4')),
    ).toBe(true);

    client.dispose();
  });

  test('disables poll interval while recording is active and re-arms watcher on sync/close failures', async () => {
    const shareDir = await makeTempDir('wcr-smb-poll-');
    mockUserDataDir = await makeTempDir('wcr-userdata-poll-');

    mockCloudConfig = {
      cloudProvider: 'smb',
      cloudStorage: true,
      cloudUpload: false,
      cloudAccountName: '',
      cloudAccountPassword: '',
      cloudGuildName: '',
      smbRemotePath: shareDir,
      remotePollIntervalSec: 30,
      remoteCombatRateLimitMbps: 5,
      remoteCacheEnabled: false,
      remoteCachePath: '',
      remoteCacheMaxStorage: 10,
      remoteClientId: 'client03',
    };

    const client = SmbRemoteClient.getInstance();
    await client.configure();
    expect(await client.ready()).toBe(true);

    const priv = client as unknown as {
      pollTimer: NodeJS.Timeout | null;
      watchRearmTimer: NodeJS.Timeout | null;
      shareWatcher: fs.FSWatcher | null;
      startWatching: () => void;
    };

    expect(priv.pollTimer).not.toBeNull();
    const getLastStatus = () =>
      sentMessages.filter((m) => m.channel === 'updateCloudStatus').pop()
        ?.args[0] as CloudStatus;

    expect(getLastStatus().watchActive).toBe(true);
    expect(getLastStatus().pollIntervalMs).toBe(30000);
    expect(typeof getLastStatus().nextPollAt).toBe('number');

    // Pausing during active combat recording clears the interval.
    client.setRecordingActive(true);
    expect(priv.pollTimer).toBeNull();
    expect(getLastStatus().pollIntervalMs).toBe(0);
    expect(getLastStatus().nextPollAt).toBeUndefined();

    // Ending combat recording restores the poll interval.
    client.setRecordingActive(false);
    expect(priv.pollTimer).not.toBeNull();
    expect(getLastStatus().pollIntervalMs).toBe(30000);
    expect(typeof getLastStatus().nextPollAt).toBe('number');

    // Active scan clears the fallback timer until the scan finishes.
    const scanPromise = client.refreshVideos();
    expect(priv.pollTimer).toBeNull();
    await scanPromise;
    expect(priv.pollTimer).not.toBeNull();
    expect(getLastStatus().pollIntervalMs).toBe(30000);
    expect(typeof getLastStatus().nextPollAt).toBe('number');

    // Unexpected close on shareWatcher schedules watchRearmTimer.
    const activeWatcher = priv.shareWatcher;
    activeWatcher?.emit('close');
    activeWatcher?.close();
    expect(priv.watchRearmTimer).not.toBeNull();

    // Clear and force fs.watch to throw synchronously -> catch block must schedule watchRearmTimer.
    if (priv.watchRearmTimer) {
      clearTimeout(priv.watchRearmTimer);
      priv.watchRearmTimer = null;
    }
    const watchSpy = jest.spyOn(fs, 'watch').mockImplementationOnce(() => {
      throw new Error('simulated watch failure');
    });
    priv.startWatching();
    expect(priv.watchRearmTimer).not.toBeNull();
    watchSpy.mockRestore();

    client.dispose();
  });

  test('falls back to .NET FileSystemWatcher on UNKNOWN (-4094) watch errors and cleans up on dispose', async () => {
    if (process.platform !== 'win32') {
      return;
    }

    const shareDir = await makeTempDir('wcr-smb-dotnet-watch-');
    mockUserDataDir = await makeTempDir('wcr-userdata-dotnet-');

    mockCloudConfig = {
      cloudProvider: 'smb',
      cloudStorage: true,
      cloudUpload: false,
      cloudAccountName: '',
      cloudAccountPassword: '',
      cloudGuildName: '',
      smbRemotePath: shareDir,
      remotePollIntervalSec: 0,
      remoteCombatRateLimitMbps: 5,
      remoteCacheEnabled: false,
      remoteCachePath: '',
      remoteCacheMaxStorage: 10,
      remoteClientId: 'client04',
    };

    const client = SmbRemoteClient.getInstance();
    await client.configure();
    expect(await client.ready()).toBe(true);

    const priv = client as unknown as {
      shareWatcher: fs.FSWatcher | null;
      watchProc: ChildProcess | null;
    };

    const fakeStdout = new PassThrough();
    const fakeStderr = new PassThrough();
    const fakeProc = Object.assign(new EventEmitter(), {
      stdout: fakeStdout,
      stderr: fakeStderr,
      kill: jest.fn(),
    });

    const spawnSpy = jest
      .spyOn(childProcess, 'spawn')
      .mockReturnValueOnce(fakeProc as unknown as ChildProcess);

    const refreshSpy = jest.spyOn(client, 'refreshVideos').mockResolvedValue();

    const unknownErr = Object.assign(
      new Error('UNKNOWN: unknown error, watch'),
      {
        code: 'UNKNOWN',
        errno: -4094,
        syscall: 'watch',
      },
    );

    priv.shareWatcher?.emit('error', unknownErr);

    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect(spawnSpy.mock.calls[0][0]).toBe('powershell.exe');
    expect(priv.watchProc).toBe(fakeProc);

    fakeStdout.emit(
      'data',
      Buffer.from('READY\r\nEVT:Raid-Illidan\\pull.mp4\r\n'),
    );

    const readyStatus = sentMessages
      .filter((m) => m.channel === 'updateCloudStatus')
      .pop()?.args[0] as CloudStatus;
    expect(readyStatus.watchActive).toBe(true);
    expect(readyStatus.pollIntervalMs).toBe(0);
    expect(readyStatus.nextPollAt).toBeUndefined();

    await new Promise((r) => setTimeout(r, 1150));
    expect(refreshSpy).toHaveBeenCalledTimes(1);

    client.dispose();
    expect(fakeProc.kill).toHaveBeenCalledTimes(1);
    expect(priv.watchProc).toBeNull();
    const disposedStatus = sentMessages
      .filter((m) => m.channel === 'updateCloudStatus')
      .pop()?.args[0] as CloudStatus;
    expect(disposedStatus.watchActive).toBe(false);

    spawnSpy.mockRestore();
    refreshSpy.mockRestore();
  });

  test('applies combat rate limit dynamically to active transfers and uses low-priority CopyFileEx', async () => {
    const shareDir = await makeTempDir('wcr-smb-throttle-');
    mockUserDataDir = await makeTempDir('wcr-userdata-throttle-');

    mockCloudConfig = {
      cloudProvider: 'smb',
      cloudStorage: true,
      cloudUpload: true,
      cloudAccountName: '',
      cloudAccountPassword: '',
      cloudGuildName: '',
      smbRemotePath: shareDir,
      remotePollIntervalSec: 0,
      remoteCombatRateLimitMbps: 5,
      remoteCacheEnabled: false,
      remoteCachePath: '',
      remoteCacheMaxStorage: 10,
      remoteClientId: 'client05',
    };

    const client = SmbRemoteClient.getInstance();
    await client.configure();

    const observedRates: number[] = [];
    const priv = client as unknown as {
      createTransferThrottleControl: () => {
        initialMaxBytesPerSec?: number;
        register?: (fn: (bps: number) => void) => () => void;
      };
    };

    const ctrl = priv.createTransferThrottleControl();
    expect(ctrl.initialMaxBytesPerSec).toBe(0);
    const unregister = ctrl.register?.((bps) => observedRates.push(bps));

    client.setRecordingActive(true);
    expect(observedRates[observedRates.length - 1]).toBe(5 * 1024 * 1024);

    client.setRecordingActive(false);
    expect(observedRates[observedRates.length - 1]).toBe(0);
    unregister?.();

    if (process.platform === 'win32') {
      const workDir = await makeTempDir('wcr-copyex-win-');
      const srcFile = path.join(workDir, 'sample-16m.bin');
      const dstFile = path.join(workDir, 'copied-16m.bin');
      await fs.promises.writeFile(
        srcFile,
        Buffer.alloc(16 * 1024 * 1024, 0x42),
      );

      const pcts: number[] = [];
      await copyFileWithProgress(
        srcFile,
        dstFile,
        -1,
        (p) => pcts.push(p),
        priv.createTransferThrottleControl(),
      );

      const dstStat = await fs.promises.stat(dstFile);
      expect(dstStat.size).toBe(16 * 1024 * 1024);
      expect(pcts[pcts.length - 1]).toBe(100);
    }

    client.dispose();
  });

  test('pauses uploads and disables live upload while recording is active when cloudUploadDisableInCombat is enabled', async () => {
    const shareDir = await makeTempDir('wcr-smb-pause-');
    mockUserDataDir = await makeTempDir('wcr-userdata-pause-');

    mockCloudConfig = {
      cloudProvider: 'smb',
      cloudStorage: true,
      cloudUpload: true,
      cloudAccountName: '',
      cloudAccountPassword: '',
      cloudGuildName: '',
      smbRemotePath: shareDir,
      remotePollIntervalSec: 0,
      remoteCombatRateLimitMbps: 5,
      smbLiveUpload: true,
      cloudUploadDisableInCombat: true,
      remoteCacheEnabled: false,
      remoteCachePath: '',
      remoteCacheMaxStorage: 10,
      remoteClientId: 'client06',
    };

    const client = SmbRemoteClient.getInstance();
    await client.configure();
    expect(client.isLiveUploadEnabled()).toBe(false);

    const uploadRates: number[] = [];
    const downloadRates: number[] = [];
    const priv = client as unknown as {
      createTransferThrottleControl: (isUpload?: boolean) => {
        initialMaxBytesPerSec?: number;
        register?: (fn: (bps: number) => void) => () => void;
      };
    };

    const uploadCtrl = priv.createTransferThrottleControl(true);
    const downloadCtrl = priv.createTransferThrottleControl(false);
    const unregUpload = uploadCtrl.register?.((bps) => uploadRates.push(bps));
    const unregDownload = downloadCtrl.register?.((bps) =>
      downloadRates.push(bps),
    );

    client.setRecordingActive(true);
    expect(uploadRates[uploadRates.length - 1]).toBe(-1);
    expect(downloadRates[downloadRates.length - 1]).toBe(5 * 1024 * 1024);

    // A paused chunked upload does not complete until recording ends.
    const workDir = await makeTempDir('wcr-pause-copy-');
    const srcFile = path.join(workDir, 'small.bin');
    const dstFile = path.join(workDir, 'small-dst.bin');
    await fs.promises.writeFile(srcFile, Buffer.alloc(1024 * 1024, 0x2a));

    let finished = false;
    const copyPromise = copyFileWithProgress(
      srcFile,
      dstFile,
      -1,
      undefined,
      priv.createTransferThrottleControl(true),
    ).then(() => {
      finished = true;
    });

    await new Promise((r) => setTimeout(r, 150));
    expect(finished).toBe(false);

    client.setRecordingActive(false);
    expect(uploadRates[uploadRates.length - 1]).toBe(0);
    await copyPromise;
    expect(finished).toBe(true);
    expect((await fs.promises.stat(dstFile)).size).toBe(1024 * 1024);

    unregUpload?.();
    unregDownload?.();
    client.dispose();
  });
});

describe('parseVodRequestPath', () => {
  test('decodes query-encoded UNC and local Windows paths without mangling slashes', () => {
    const unc = '\\\\nas-server\\raid-vods\\Player-1\\boss kill.mp4';
    expect(
      parseVodRequestPath(`vod://wcr/?path=${encodeURIComponent(unc)}#t=42.5`),
    ).toBe(unc);

    const local = 'C:\\Users\\Test\\Videos\\clip.mp4';
    expect(
      parseVodRequestPath(
        `vod://wcr/?path=${encodeURIComponent(local)}&t=123456#t=5`,
      ),
    ).toBe(local);
  });
});
