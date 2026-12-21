import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  getFileOwners,
  parseOwnerLines,
  populateManualFileOwners,
} from '../../storage/fileOwner';
import { Flavour, RendererVideo } from '../../main/types';
import { VideoCategory } from '../../types/VideoCategory';

const makeVideo = (overrides: Partial<RendererVideo> = {}): RendererVideo => ({
  category: VideoCategory.Manual,
  duration: 60,
  result: true,
  flavour: Flavour.Retail,
  combatants: [],
  overrun: 3,
  videoName: 'manual-test',
  mtime: 1000,
  videoSource: 'C:\\Recordings\\manual-test.mp4',
  isProtected: false,
  cloud: false,
  multiPov: [],
  uniqueId: 'manual-test-disk',
  ...overrides,
});

describe('fileOwner', () => {
  test('parseOwnerLines parses tab-delimited path and owner pairs', () => {
    const output = [
      '',
      'C:\\Recordings\\a.mp4\tNINE_THOUSAND\\cjmil',
      '\\\\ROSEWILL\\WoWRecordings\\WCR\\Manual\\b.mp4\tROSEWILL\\CJ',
      'malformed-line-without-tab',
      '',
    ].join('\r\n');

    const map = parseOwnerLines(output);

    expect(map.size).toBe(2);
    expect(map.get('C:\\Recordings\\a.mp4')).toBe('NINE_THOUSAND\\cjmil');
    expect(map.get('\\\\ROSEWILL\\WoWRecordings\\WCR\\Manual\\b.mp4')).toBe(
      'ROSEWILL\\CJ',
    );
  });

  test('populateManualFileOwners resolves owner for Manual files only and skips missing files', async () => {
    const tmpDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'wcr-owner-test-'),
    );
    const manualFile = path.join(tmpDir, 'manual-recording.mp4');
    const raidFile = path.join(tmpDir, 'raid-recording.mp4');
    const missingManualFile = path.join(tmpDir, 'does-not-exist.mp4');

    try {
      await fs.promises.writeFile(manualFile, 'test');
      await fs.promises.writeFile(raidFile, 'test');

      const manualVideo = makeVideo({
        category: VideoCategory.Manual,
        videoSource: manualFile,
      });
      const raidVideo = makeVideo({
        category: VideoCategory.Raids,
        videoSource: raidFile,
      });
      const missingVideo = makeVideo({
        category: VideoCategory.Manual,
        videoSource: missingManualFile,
      });

      await populateManualFileOwners([manualVideo, raidVideo, missingVideo]);

      expect(typeof manualVideo.fileOwner).toBe('string');
      expect((manualVideo.fileOwner || '').length).toBeGreaterThan(0);
      if (process.platform === 'win32') {
        expect(manualVideo.fileOwner).not.toMatch(/^S-1-/);
      }
      expect(raidVideo.fileOwner).toBeUndefined();
      expect(missingVideo.fileOwner).toBeUndefined();

      const emptyOwners = await getFileOwners([]);
      expect(emptyOwners.size).toBe(0);
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
