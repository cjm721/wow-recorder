import path from 'path';
import { FileInfo, Flavour, Metadata } from '../../main/types';
import { VideoCategory } from '../../types/VideoCategory';
import DiskSizeMonitor from '../../storage/DiskSizeMonitor';

const GIB = 1024 ** 3;

const mockConfig: Record<string, unknown> = {
  storagePath: 'C:\\Recordings',
  maxStorage: 10,
  storageLimit: true,
  storageLimitUploadedOnly: true,
};

let mockFiles: FileInfo[] = [];
let mockMetadataByFile: Record<string, Metadata> = {};
let deletedFiles: string[] = [];
let refreshStatusCount = 0;
let refreshVideosCount = 0;
let mockProviderMatcher:
  | ((filePath: string, metadata: Metadata) => boolean)
  | null = null;

jest.mock('../../config/ConfigService', () => ({
  __esModule: true,
  default: {
    getInstance: () => ({
      get: <T>(key: string): T => mockConfig[key] as T,
    }),
  },
}));

jest.mock('../../storage/DiskClient', () => ({
  __esModule: true,
  default: {
    getInstance: () => ({
      refreshStatus: () => {
        refreshStatusCount += 1;
      },
      refreshVideos: () => {
        refreshVideosCount += 1;
      },
    }),
  },
}));

jest.mock('../../storage/RemoteStorageManager', () => ({
  __esModule: true,
  default: {
    getInstance: () => ({
      waitForReady: async () => {},
      getActiveClient: () => ({
        getUploadedMatcher: async () => mockProviderMatcher,
      }),
    }),
  },
}));

jest.mock('../../main/util', () => ({
  getSortedVideos: async () => mockFiles,
  getMetadataForVideo: async (filePath: string) => mockMetadataByFile[filePath],
  deleteVideoDisk: async (filePath: string) => {
    deletedFiles.push(filePath);
    return true;
  },
}));

const makeMeta = (overrides: Partial<Metadata> = {}): Metadata => ({
  category: VideoCategory.Raids,
  duration: 120,
  overrun: 3,
  result: true,
  flavour: Flavour.Retail,
  combatants: [],
  start: 1000,
  protected: false,
  ...overrides,
});

describe('DiskSizeMonitor storageLimitUploadedOnly', () => {
  beforeEach(() => {
    mockConfig.storagePath = 'C:\\Recordings';
    mockConfig.maxStorage = 10;
    mockConfig.storageLimit = true;
    mockConfig.storageLimitUploadedOnly = true;

    deletedFiles = [];
    refreshStatusCount = 0;
    refreshVideosCount = 0;
    mockProviderMatcher = null;

    // 4 files x 4 GB = 16 GB total (target 95% of 10 GB = 9.5 GB => need to free >= 6.5 GB).
    mockFiles = [
      {
        name: 'C:\\Recordings\\01-unuploaded-oldest.mp4',
        size: 4 * GIB,
        mtime: 1,
        birthTime: 1,
      },
      {
        name: 'C:\\Recordings\\02-uploaded-protected.mp4',
        size: 4 * GIB,
        mtime: 2,
        birthTime: 2,
      },
      {
        name: 'C:\\Recordings\\03-uploaded-old.mp4',
        size: 4 * GIB,
        mtime: 3,
        birthTime: 3,
      },
      {
        name: 'C:\\Recordings\\04-uploaded-newer.mp4',
        size: 4 * GIB,
        mtime: 4,
        birthTime: 4,
      },
    ];

    mockMetadataByFile = {
      'C:\\Recordings\\01-unuploaded-oldest.mp4': makeMeta(),
      'C:\\Recordings\\02-uploaded-protected.mp4': makeMeta({
        protected: true,
      }),
      'C:\\Recordings\\03-uploaded-old.mp4': makeMeta(),
      'C:\\Recordings\\04-uploaded-newer.mp4': makeMeta(),
    };
  });

  test('deletes only uploaded non-protected files while preserving un-uploaded files', async () => {
    const uploaded = new Set([
      '02-uploaded-protected.mp4',
      '03-uploaded-old.mp4',
      '04-uploaded-newer.mp4',
    ]);
    mockProviderMatcher = (filePath) => uploaded.has(path.basename(filePath));

    await new DiskSizeMonitor().run();

    expect(deletedFiles).toEqual([
      'C:\\Recordings\\03-uploaded-old.mp4',
      'C:\\Recordings\\04-uploaded-newer.mp4',
    ]);
    expect(refreshStatusCount).toBe(1);
    expect(refreshVideosCount).toBe(1);
  });

  test('skips deleting anything when Only Delete Uploaded is enabled and cloud provider is unavailable', async () => {
    mockProviderMatcher = null;

    await new DiskSizeMonitor().run();

    expect(deletedFiles).toEqual([]);
    expect(refreshStatusCount).toBe(0);
    expect(refreshVideosCount).toBe(0);
  });

  test('deletes oldest non-protected files regardless of upload status when option is disabled', async () => {
    mockConfig.storageLimitUploadedOnly = false;
    mockProviderMatcher = null;

    await new DiskSizeMonitor().run();

    expect(deletedFiles).toEqual([
      'C:\\Recordings\\01-unuploaded-oldest.mp4',
      'C:\\Recordings\\03-uploaded-old.mp4',
    ]);
    expect(refreshStatusCount).toBe(1);
    expect(refreshVideosCount).toBe(1);
  });

  test('deleteAllUploaded removes all unprotected uploaded files even when storageLimit is disabled', async () => {
    mockConfig.storageLimit = false;
    mockConfig.maxStorage = 100;
    mockConfig.storageLimitUploadedOnly = false;

    const uploaded = new Set([
      '02-uploaded-protected.mp4',
      '03-uploaded-old.mp4',
      '04-uploaded-newer.mp4',
    ]);
    mockProviderMatcher = (filePath) => uploaded.has(path.basename(filePath));

    const result = await new DiskSizeMonitor().deleteAllUploaded();

    expect(result).toEqual({
      ok: true,
      deletedCount: 2,
      freedBytes: 8 * GIB,
    });
    expect(deletedFiles).toEqual([
      'C:\\Recordings\\03-uploaded-old.mp4',
      'C:\\Recordings\\04-uploaded-newer.mp4',
    ]);
    expect(refreshStatusCount).toBe(1);
    expect(refreshVideosCount).toBe(1);
  });

  test('deleteAllUploaded fails closed when cloud provider is unavailable', async () => {
    mockProviderMatcher = null;

    const result = await new DiskSizeMonitor().deleteAllUploaded();

    expect(result).toEqual({
      ok: false,
      deletedCount: 0,
      freedBytes: 0,
      reason: 'unavailable',
    });
    expect(deletedFiles).toEqual([]);
    expect(refreshStatusCount).toBe(0);
    expect(refreshVideosCount).toBe(0);
  });

  test('runManualScan deletes up to maxStorage while respecting storageLimitUploadedOnly when auto-delete is off', async () => {
    mockConfig.storageLimit = false;
    mockConfig.maxStorage = 10;
    mockConfig.storageLimitUploadedOnly = true;

    const uploaded = new Set([
      '02-uploaded-protected.mp4',
      '03-uploaded-old.mp4',
      '04-uploaded-newer.mp4',
    ]);
    mockProviderMatcher = (filePath) => uploaded.has(path.basename(filePath));

    const result = await new DiskSizeMonitor().runManualScan();

    expect(result).toEqual({
      ok: true,
      deletedCount: 2,
      freedBytes: 8 * GIB,
    });
    expect(deletedFiles).toEqual([
      'C:\\Recordings\\03-uploaded-old.mp4',
      'C:\\Recordings\\04-uploaded-newer.mp4',
    ]);
    expect(refreshStatusCount).toBe(1);
    expect(refreshVideosCount).toBe(1);
  });

  test('runManualScan deletes oldest regardless of upload status when storageLimitUploadedOnly is false', async () => {
    mockConfig.storageLimit = false;
    mockConfig.maxStorage = 10;
    mockConfig.storageLimitUploadedOnly = false;
    mockProviderMatcher = null;

    const result = await new DiskSizeMonitor().runManualScan();

    expect(result).toEqual({
      ok: true,
      deletedCount: 2,
      freedBytes: 8 * GIB,
    });
    expect(deletedFiles).toEqual([
      'C:\\Recordings\\01-unuploaded-oldest.mp4',
      'C:\\Recordings\\03-uploaded-old.mp4',
    ]);
  });

  test('runManualScan fails closed when storageLimitUploadedOnly is enabled and cloud is unavailable', async () => {
    mockConfig.storageLimit = false;
    mockConfig.maxStorage = 10;
    mockConfig.storageLimitUploadedOnly = true;
    mockProviderMatcher = null;

    const result = await new DiskSizeMonitor().runManualScan();

    expect(result).toEqual({
      ok: false,
      deletedCount: 0,
      freedBytes: 0,
      reason: 'unavailable',
    });
    expect(deletedFiles).toEqual([]);
  });

  test('runManualScan returns under-limit when usage is already below threshold', async () => {
    mockConfig.storageLimit = false;
    mockConfig.maxStorage = 100;

    const result = await new DiskSizeMonitor().runManualScan();

    expect(result).toEqual({
      ok: true,
      deletedCount: 0,
      freedBytes: 0,
      reason: 'under-limit',
    });
    expect(deletedFiles).toEqual([]);
  });
});
