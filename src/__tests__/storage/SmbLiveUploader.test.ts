import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import SmbLiveUploader from '../../storage/SmbLiveUploader';
import { resolveMovedVodTarget } from '../../main/vodUrlUtils';
import { Flavour, Metadata } from '../../main/types';
import { VideoCategory } from '../../types/VideoCategory';

const execFileAsync = promisify(execFile);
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

  test('stages live EVENT m3u8 + provisional JSON in LIVE folder and moves to final destination with redirect', async () => {
    const ffmpegExe = path.resolve(
      process.cwd(),
      'release/app/node_modules/noobs/dist/bin/ffmpeg.exe',
    );
    const srcDir = await makeTempDir('wcr-live-view-src-');
    const remoteDir = await makeTempDir('wcr-live-view-dst-');
    const liveDir = path.join(remoteDir, 'LIVE');
    const finalDir = path.join(remoteDir, 'Thrall-Illidan');
    const sampleMp4 = path.join(srcDir, 'sample.mp4');
    const srcFile = path.join(srcDir, 'recording.mp4');

    await execFileAsync(ffmpegExe, [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=160x120:r=30:d=3',
      '-c:v',
      'libx264',
      '-g',
      '30',
      '-keyint_min',
      '30',
      '-movflags',
      'frag_keyframe+empty_moov',
      sampleMp4,
    ]);

    const fullBuf = await fs.promises.readFile(sampleMp4);
    const splitPoint = Math.floor(fullBuf.length * 0.7);
    await fs.promises.writeFile(srcFile, fullBuf.subarray(0, splitPoint));

    let livePublishedCount = 0;
    const liveBaseName = 'Thrall-Illidan - obs - Live Boss.mp4';
    const finalBaseName = '2026-12-17 - Live Boss (Kill).mp4';
    const liveMeta: Metadata = {
      ...makeMeta(),
      duration: 0,
      live: true,
    };

    const uploader = new SmbLiveUploader();
    const started = uploader.startSession({
      sourcePath: srcFile,
      targetDir: liveDir,
      finalBaseName: liveBaseName,
      liveMetadata: liveMeta,
      onLivePublished: () => {
        livePublishedCount += 1;
      },
      rateLimitMbps: -1,
    });
    expect(started).toBe(true);

    // Wait for initial fragments to flush and live manifest + provisional JSON to appear in LIVE/.
    const liveM3u8Path = path.join(
      liveDir,
      'Thrall-Illidan - obs - Live Boss.m3u8',
    );
    const liveMp4Path = path.join(liveDir, liveBaseName);
    const liveJsonPath = path.join(
      liveDir,
      'Thrall-Illidan - obs - Live Boss.json',
    );
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(liveM3u8Path) && Date.now() < deadline) {
      await sleep(100);
    }

    expect(livePublishedCount).toBe(1);
    const liveManifest = await fs.promises.readFile(liveM3u8Path, 'utf-8');
    expect(liveManifest).toContain('#EXT-X-PLAYLIST-TYPE:EVENT');
    expect(liveManifest).not.toContain('#EXT-X-ENDLIST');

    const provisionalJson = JSON.parse(
      await fs.promises.readFile(liveJsonPath, 'utf-8'),
    ) as Metadata;
    expect(provisionalJson.live).toBe(true);

    // Append remaining recording bytes and finalize into finalDir with normal name.
    await fs.promises.appendFile(srcFile, fullBuf.subarray(splitPoint));
    const ok = await uploader.finalizeSession({
      sourcePath: srcFile,
      finalTargetDir: finalDir,
      finalBaseName,
      rateLimitMbps: -1,
      metadata: makeMeta(),
    });

    expect(ok).toBe(true);
    const finalEntries = await fs.promises.readdir(finalDir);
    expect(finalEntries.sort()).toEqual([
      '2026-12-17 - Live Boss (Kill).json',
      '2026-12-17 - Live Boss (Kill).m3u8',
      '2026-12-17 - Live Boss (Kill).mp4',
    ]);

    const finalMp4Path = path.join(finalDir, finalBaseName);
    const finalM3u8Path = path.join(
      finalDir,
      '2026-12-17 - Live Boss (Kill).m3u8',
    );
    const finalJsonPath = path.join(
      finalDir,
      '2026-12-17 - Live Boss (Kill).json',
    );

    const finalManifest = await fs.promises.readFile(finalM3u8Path, 'utf-8');
    expect(finalManifest).toContain('#EXT-X-PLAYLIST-TYPE:VOD');
    expect(finalManifest).toContain('#EXT-X-ENDLIST');
    expect(finalManifest).toContain(
      '2026-12-17%20-%20Live%20Boss%20(Kill).mp4',
    );

    const finalJson = JSON.parse(
      await fs.promises.readFile(finalJsonPath, 'utf-8'),
    ) as Metadata;
    expect(finalJson.live).toBe(false);
    expect(finalJson.size).toBe(fullBuf.length);

    // LIVE/ should retain only the share-relative redirect marker so viewers
    // using different drive letters or UNC roots finish seamlessly.
    const liveEntries = await fs.promises.readdir(liveDir);
    expect(liveEntries).toEqual([
      'Thrall-Illidan - obs - Live Boss.moved.json',
    ]);
    const redirectJson = JSON.parse(
      await fs.promises.readFile(
        path.join(liveDir, 'Thrall-Illidan - obs - Live Boss.moved.json'),
        'utf-8',
      ),
    ) as { mp4RelPath?: string; m3u8RelPath?: string; mp4Path?: string };
    expect(redirectJson.mp4RelPath).toBe(
      'Thrall-Illidan/2026-12-17 - Live Boss (Kill).mp4',
    );
    expect(redirectJson.m3u8RelPath).toBe(
      'Thrall-Illidan/2026-12-17 - Live Boss (Kill).m3u8',
    );
    expect(redirectJson.mp4Path).toBeUndefined();
    expect(await resolveMovedVodTarget(liveMp4Path)).toBe(finalMp4Path);
    expect(await resolveMovedVodTarget(liveM3u8Path)).toBe(finalM3u8Path);
  });

  test('abortSession removes live mp4, m3u8, json and invokes onLiveAborted', async () => {
    const ffmpegExe = path.resolve(
      process.cwd(),
      'release/app/node_modules/noobs/dist/bin/ffmpeg.exe',
    );
    const srcDir = await makeTempDir('wcr-live-abort-view-src-');
    const remoteDir = await makeTempDir('wcr-live-abort-view-dst-');
    const srcFile = path.join(srcDir, 'recording.mp4');

    await execFileAsync(ffmpegExe, [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=160x120:r=30:d=2',
      '-c:v',
      'libx264',
      '-g',
      '30',
      '-keyint_min',
      '30',
      '-movflags',
      'frag_keyframe+empty_moov',
      srcFile,
    ]);

    let abortedCount = 0;
    const uploader = new SmbLiveUploader();
    uploader.startSession({
      sourcePath: srcFile,
      targetDir: remoteDir,
      finalBaseName: 'obs - Aborted Boss.mp4',
      liveMetadata: { ...makeMeta(), live: true },
      onLiveAborted: () => {
        abortedCount += 1;
      },
      rateLimitMbps: -1,
    });

    const m3u8Path = path.join(remoteDir, 'obs - Aborted Boss.m3u8');
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(m3u8Path) && Date.now() < deadline) {
      await sleep(100);
    }
    expect(fs.existsSync(m3u8Path)).toBe(true);

    await uploader.abortSession(srcFile);
    expect(abortedCount).toBe(1);
    const entries = await fs.promises.readdir(remoteDir);
    expect(entries).toHaveLength(0);
  });

  test('pipelines multiple concurrent writes over high-latency SMB targets', async () => {
    const srcDir = await makeTempDir('wcr-live-pipe-src-');
    const remoteDir = await makeTempDir('wcr-live-pipe-dst-');
    const srcFile = path.join(srcDir, 'large-recording.mp4');

    const payload = Buffer.concat([
      Buffer.from('ftypmp42moov-hdr-moof'),
      Buffer.alloc(10 * 1024 * 1024, 0x5a),
    ]);
    await fs.promises.writeFile(srcFile, payload);

    let currentInflight = 0;
    let peakInflight = 0;
    const origOpen = fs.promises.open.bind(fs.promises);
    const openSpy = jest
      .spyOn(fs.promises, 'open')
      .mockImplementation(async (p, flags, mode) => {
        const handle = await origOpen(p, flags, mode);
        if (String(p).includes('wcr-live-pipe-dst-') && flags === 'w') {
          const origWrite = handle.write.bind(handle);
          handle.write = (async (
            buffer: Buffer,
            offset?: number,
            length?: number,
            position?: number,
          ) => {
            currentInflight += 1;
            peakInflight = Math.max(peakInflight, currentInflight);
            try {
              await sleep(60);
              return await origWrite(buffer, offset, length, position);
            } finally {
              currentInflight -= 1;
            }
          }) as typeof handle.write;
        }
        return handle;
      });

    try {
      const uploader = new SmbLiveUploader();
      uploader.startSession({
        sourcePath: srcFile,
        targetDir: remoteDir,
        rateLimitMbps: -1,
      });

      const ok = await uploader.finalizeSession({
        sourcePath: srcFile,
        finalBaseName: 'Pipelined.mp4',
        rateLimitMbps: -1,
        metadata: makeMeta(),
      });

      expect(ok).toBe(true);
      expect(peakInflight).toBeGreaterThan(1);

      const finalMp4 = await fs.promises.readFile(
        path.join(remoteDir, 'Pipelined.mp4'),
      );
      expect(finalMp4.equals(payload)).toBe(true);
    } finally {
      openSpy.mockRestore();
    }
  });
});
