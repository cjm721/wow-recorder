import fs from 'fs';
import os from 'os';
import path from 'path';
import SmbLiveUploader from '../../storage/SmbLiveUploader';
import { Flavour, Metadata } from '../../main/types';
import { VideoCategory } from '../../types/VideoCategory';

const tempDirs: string[] = [];

const makeTempDir = async (prefix: string) => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const makeMeta = (): Metadata => ({
  category: VideoCategory.Raids,
  duration: 120,
  overrun: 3,
  result: true,
  flavour: Flavour.Retail,
  encounterID: 3470,
  encounterName: 'Test Boss',
  difficultyID: 15,
  difficulty: 'HC',
  combatants: [],
  player: {
    _GUID: 'Player-1-001',
    _name: 'Thrall',
    _realm: 'Illidan',
  },
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('SmbLiveUploader', () => {
  test('tails a growing fMP4 file and commits final MP4 + JSON sidecar', async () => {
    const srcDir = await makeTempDir('wcr-live-src-');
    const remoteDir = await makeTempDir('wcr-live-dst-');
    const srcFile = path.join(srcDir, 'recording.mp4');

    const header = Buffer.concat([
      Buffer.from('ftypmp42moov-header-v1-'),
      Buffer.alloc(128, 0x11),
      Buffer.from('moof'),
      Buffer.alloc(2048, 0x22),
    ]);
    await fs.promises.writeFile(srcFile, header);

    const uploader = new SmbLiveUploader();
    const started = uploader.startSession({
      sourcePath: srcFile,
      targetDir: remoteDir,
      rateLimitMbps: -1,
    });
    expect(started).toBe(true);
    expect(uploader.hasSession(srcFile)).toBe(true);

    // Wait briefly so the initial chunk streams while active, then append new fragments.
    await sleep(250);
    const fragment2 = Buffer.concat([
      Buffer.from('moof'),
      Buffer.alloc(4096, 0x33),
    ]);
    await fs.promises.appendFile(srcFile, fragment2);

    await sleep(250);
    const fragment3 = Buffer.concat([
      Buffer.from('moof'),
      Buffer.alloc(1024, 0x44),
      Buffer.from('mfra'),
    ]);
    await fs.promises.appendFile(srcFile, fragment3);

    const progressUpdates: number[] = [];
    const ok = await uploader.finalizeSession({
      sourcePath: srcFile,
      finalBaseName: 'Boss - Kill.mp4',
      rateLimitMbps: -1,
      progressCallback: (p) => progressUpdates.push(p),
      metadata: makeMeta(),
    });

    expect(ok).toBe(true);
    expect(uploader.hasSession(srcFile)).toBe(false);
    expect(progressUpdates[progressUpdates.length - 1]).toBe(100);

    const expectedBytes = Buffer.concat([header, fragment2, fragment3]);
    const finalMp4 = await fs.promises.readFile(
      path.join(remoteDir, 'Boss - Kill.mp4'),
    );
    expect(finalMp4.equals(expectedBytes)).toBe(true);

    const sidecar = JSON.parse(
      await fs.promises.readFile(
        path.join(remoteDir, 'Boss - Kill.json'),
        'utf-8',
      ),
    ) as Metadata;
    expect(sidecar.size).toBe(expectedBytes.length);

    const entries = await fs.promises.readdir(remoteDir);
    expect(entries.some((n) => n.endsWith('.part'))).toBe(false);
  });

  test('patches in-place header updates when moof offset is unchanged', async () => {
    const srcDir = await makeTempDir('wcr-live-patch-src-');
    const remoteDir = await makeTempDir('wcr-live-patch-dst-');
    const srcFile = path.join(srcDir, 'recording.mp4');

    const initial = Buffer.concat([
      Buffer.from('ftyp____moov_dur0'),
      Buffer.alloc(256, 0x01),
      Buffer.from('moof'),
      Buffer.alloc(1024, 0x02),
    ]);
    await fs.promises.writeFile(srcFile, initial);

    const uploader = new SmbLiveUploader();
    uploader.startSession({
      sourcePath: srcFile,
      targetDir: remoteDir,
      rateLimitMbps: -1,
    });

    await sleep(250);

    // Update duration bytes in-place inside moov without moving moof.
    const fh = await fs.promises.open(srcFile, 'r+');
    await fh.write(Buffer.from('dur9'), 0, 4, 13);
    await fh.close();

    const ok = await uploader.finalizeSession({
      sourcePath: srcFile,
      finalBaseName: 'Patched.mp4',
      metadata: makeMeta(),
    });

    expect(ok).toBe(true);
    const finalBuf = await fs.promises.readFile(
      path.join(remoteDir, 'Patched.mp4'),
    );
    expect(finalBuf.subarray(0, 17).toString()).toBe('ftyp____moov_dur9');
  });

  test('falls back and cleans up .part when moof offset shifts', async () => {
    const srcDir = await makeTempDir('wcr-live-shift-src-');
    const remoteDir = await makeTempDir('wcr-live-shift-dst-');
    const srcFile = path.join(srcDir, 'recording.mp4');

    const initial = Buffer.concat([
      Buffer.from('ftyp____moov'),
      Buffer.alloc(64, 0x01),
      Buffer.from('moof'),
      Buffer.alloc(1024, 0x02),
    ]);
    await fs.promises.writeFile(srcFile, initial);

    const uploader = new SmbLiveUploader();
    uploader.startSession({
      sourcePath: srcFile,
      targetDir: remoteDir,
      rateLimitMbps: -1,
    });

    await sleep(250);

    // Rewrite with shifted moof offset (e.g., non-fragmented rewrite).
    const shifted = Buffer.concat([
      Buffer.from('ftyp____moov'),
      Buffer.alloc(128, 0x05),
      Buffer.from('moof'),
      Buffer.alloc(1024, 0x02),
    ]);
    await fs.promises.writeFile(srcFile, shifted);

    const ok = await uploader.finalizeSession({
      sourcePath: srcFile,
      finalBaseName: 'Shifted.mp4',
      metadata: makeMeta(),
    });

    expect(ok).toBe(false);
    const entries = await fs.promises.readdir(remoteDir);
    expect(entries).toHaveLength(0);
  });

  test('abortSession cleans up temporary .part file', async () => {
    const srcDir = await makeTempDir('wcr-live-abort-src-');
    const remoteDir = await makeTempDir('wcr-live-abort-dst-');
    const srcFile = path.join(srcDir, 'recording.mp4');

    await fs.promises.writeFile(
      srcFile,
      Buffer.concat([Buffer.from('ftypmoovmoof'), Buffer.alloc(1024, 0x07)]),
    );

    const uploader = new SmbLiveUploader();
    uploader.startSession({
      sourcePath: srcFile,
      targetDir: remoteDir,
      rateLimitMbps: -1,
    });

    await sleep(200);
    await uploader.abortSession(srcFile);

    expect(uploader.hasSession(srcFile)).toBe(false);
    const entries = await fs.promises.readdir(remoteDir);
    expect(entries).toHaveLength(0);
  });
});
