import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import {
  generateFmp4HlsManifest,
  IncrementalFmp4Indexer,
} from '../../storage/Fmp4HlsIndexer';
import {
  parseVodRequestPath,
  rewriteHlsManifestForVod,
} from '../../main/vodUrlUtils';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

const makeTempDir = async (prefix: string) => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Fmp4HlsIndexer and vod HLS rewriting', () => {
  test('generates valid byte-range HLS manifest from a real fragmented MP4', async () => {
    const ffmpegExe = path.resolve(
      process.cwd(),
      'release/app/node_modules/noobs/dist/bin/ffmpeg.exe',
    );
    expect(fs.existsSync(ffmpegExe)).toBe(true);

    const dir = await makeTempDir('wcr-hls-fmp4-');
    const mp4Path = path.join(dir, 'Boss - Kill.mp4');

    // Generate a 3-second 1s-GOP fragmented MP4 with audio matching noobs flags.
    await execFileAsync(ffmpegExe, [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=320x240:r=30:d=3',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=3',
      '-c:v',
      'libx264',
      '-g',
      '30',
      '-keyint_min',
      '30',
      '-c:a',
      'aac',
      '-movflags',
      'frag_keyframe+empty_moov',
      mp4Path,
    ]);

    const stat = await fs.promises.stat(mp4Path);
    const manifest = await generateFmp4HlsManifest(mp4Path, 'Boss - Kill.mp4');

    expect(manifest).not.toBeNull();
    const lines = manifest!.split('\n');
    expect(lines[0]).toBe('#EXTM3U');
    expect(manifest).toContain('#EXT-X-VERSION:7');
    expect(manifest).toContain('#EXT-X-PLAYLIST-TYPE:VOD');
    expect(manifest).toContain(
      '#EXT-X-MAP:URI="Boss%20-%20Kill.mp4",BYTERANGE="',
    );
    expect(manifest).toContain('#EXT-X-ENDLIST');

    // Verify all byte ranges are contiguous, non-overlapping, and cover the fragments.
    const mapMatch = manifest!.match(/BYTERANGE="(\d+)@(\d+)"/);
    expect(mapMatch).not.toBeNull();
    const initLen = Number(mapMatch![1]);
    const initOff = Number(mapMatch![2]);
    expect(initOff).toBe(0);
    expect(initLen).toBeGreaterThan(100);

    const segMatches = Array.from(
      manifest!.matchAll(/#EXTINF:([\d.]+),\n#EXT-X-BYTERANGE:(\d+)@(\d+)/g),
    );
    expect(segMatches.length).toBeGreaterThanOrEqual(2);

    let totalDur = 0;
    let expectedOffset = initLen;
    for (const m of segMatches) {
      const dur = Number(m[1]);
      const len = Number(m[2]);
      const off = Number(m[3]);
      expect(off).toBe(expectedOffset);
      expect(len).toBeGreaterThan(0);
      totalDur += dur;
      expectedOffset += len;
    }

    expect(totalDur).toBeCloseTo(3.0, 1);
    expect(expectedOffset).toBeLessThanOrEqual(stat.size);
  });

  test('returns null for standard non-fragmented MP4 without moof', async () => {
    const ffmpegExe = path.resolve(
      process.cwd(),
      'release/app/node_modules/noobs/dist/bin/ffmpeg.exe',
    );
    const dir = await makeTempDir('wcr-hls-std-');
    const mp4Path = path.join(dir, 'standard.mp4');

    await execFileAsync(ffmpegExe, [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=160x120:r=10:d=1',
      '-c:v',
      'libx264',
      '-movflags',
      '+faststart',
      mp4Path,
    ]);

    const manifest = await generateFmp4HlsManifest(mp4Path, 'standard.mp4');
    expect(manifest).toBeNull();
  });

  test('rewrites relative MP4 URIs in m3u8 to absolute vod:// URLs for UNC paths', () => {
    const uncManifestPath =
      '\\\\NAS\\WoWRecordings\\WCR\\Thrall-Illidan\\Boss - Kill.m3u8';
    const raw = [
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      '#EXT-X-MAP:URI="Boss%20-%20Kill.mp4",BYTERANGE="1200@0"',
      '#EXTINF:1.000000,',
      '#EXT-X-BYTERANGE:5000@1200',
      'Boss%20-%20Kill.mp4',
      '#EXT-X-ENDLIST',
    ].join('\n');

    const rewritten = rewriteHlsManifestForVod(raw, uncManifestPath);
    const mapUriMatch = rewritten.match(/URI="([^"]+)"/);
    expect(mapUriMatch).not.toBeNull();
    expect(parseVodRequestPath(mapUriMatch![1])).toBe(
      '\\\\NAS\\WoWRecordings\\WCR\\Thrall-Illidan\\Boss - Kill.mp4',
    );

    const rewrittenLines = rewritten.split('\n');
    expect(parseVodRequestPath(rewrittenLines[5])).toBe(
      '\\\\NAS\\WoWRecordings\\WCR\\Thrall-Illidan\\Boss - Kill.mp4',
    );
  });

  test('IncrementalFmp4Indexer emits EVENT playlist while growing and appends ENDLIST on finish', async () => {
    const ffmpegExe = path.resolve(
      process.cwd(),
      'release/app/node_modules/noobs/dist/bin/ffmpeg.exe',
    );
    const dir = await makeTempDir('wcr-hls-inc-');
    const mp4Path = path.join(dir, 'LiveBoss.mp4');

    await execFileAsync(ffmpegExe, [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=green:s=160x120:r=30:d=3',
      '-c:v',
      'libx264',
      '-g',
      '30',
      '-keyint_min',
      '30',
      '-movflags',
      'frag_keyframe+empty_moov',
      mp4Path,
    ]);

    const stat = await fs.promises.stat(mp4Path);
    const halfLimit = Math.floor(stat.size * 0.65);

    const handle = await fs.promises.open(mp4Path, 'r');
    try {
      const indexer = new IncrementalFmp4Indexer();
      const firstAdded = await indexer.scanUntil(handle, halfLimit);
      expect(firstAdded).toBe(true);
      const midCount = indexer.getSegmentCount();
      expect(midCount).toBeGreaterThanOrEqual(1);

      const midPlaylist = indexer.renderPlaylist('LiveBoss.mp4', {
        playlistType: 'EVENT',
        ended: false,
      });
      expect(midPlaylist).not.toBeNull();
      expect(midPlaylist).toContain('#EXT-X-PLAYLIST-TYPE:EVENT');
      expect(midPlaylist).not.toContain('#EXT-X-ENDLIST');

      await indexer.scanUntil(handle, stat.size);
      indexer.finalizeTrailingSegment();
      expect(indexer.getSegmentCount()).toBeGreaterThan(midCount);

      const finalPlaylist = indexer.renderPlaylist('LiveBoss.mp4', {
        playlistType: 'EVENT',
        ended: true,
      });
      expect(finalPlaylist).toContain('#EXT-X-PLAYLIST-TYPE:EVENT');
      expect(finalPlaylist).toContain('#EXT-X-ENDLIST');
    } finally {
      await handle.close();
    }
  });
});
