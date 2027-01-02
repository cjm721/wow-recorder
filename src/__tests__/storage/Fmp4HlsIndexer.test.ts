import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import {
  filterFmp4InitSegment,
  filterFmp4MediaSegment,
  generateFmp4HlsManifest,
  IncrementalFmp4Indexer,
} from '../../storage/Fmp4HlsIndexer';
import RemoteMetadataCache from '../../storage/RemoteMetadataCache';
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

  test('filters multi-track OBS fMP4 down to 1 video and 1 audio track for MSE', async () => {
    const ffmpegExe = path.resolve(
      process.cwd(),
      'release/app/node_modules/noobs/dist/bin/ffmpeg.exe',
    );
    expect(fs.existsSync(ffmpegExe)).toBe(true);

    const dir = await makeTempDir('wcr-hls-multitrack-');
    const mp4Path = path.join(dir, 'MultiTrack.mp4');

    // Generate a 1-video + 6-audio-track fragmented MP4 matching OBS/noobs multi-track output.
    await execFileAsync(ffmpegExe, [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=2:size=320x240:rate=30',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=2',
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-map',
      '1:a',
      '-map',
      '1:a',
      '-map',
      '1:a',
      '-map',
      '1:a',
      '-map',
      '1:a',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-g',
      '30',
      '-c:a',
      'aac',
      '-movflags',
      'frag_keyframe+empty_moov+default_base_moof',
      mp4Path,
    ]);

    const manifest = await generateFmp4HlsManifest(
      mp4Path,
      path.basename(mp4Path),
    );
    expect(manifest).not.toBeNull();
    const rewritten = rewriteHlsManifestForVod(
      manifest!,
      path.join(dir, 'MultiTrack.m3u8'),
    );
    expect(rewritten).toContain('&hls=1');

    const mapMatch = rewritten.match(
      /#EXT-X-MAP:URI="([^"]+)",BYTERANGE="(\d+)@(\d+)"/,
    );
    expect(mapMatch).not.toBeNull();
    expect(parseVodRequestPath(mapMatch![1])).toBe(mp4Path);

    const rawBytes = await fs.promises.readFile(mp4Path);
    const initLen = Number(mapMatch![2]);
    const initOffset = Number(mapMatch![3]);
    const initSlice = rawBytes.subarray(initOffset, initOffset + initLen);

    const { buffer: filteredInit, keepTrackIds } =
      filterFmp4InitSegment(initSlice);
    expect(keepTrackIds).not.toBeNull();
    expect(keepTrackIds!.size).toBe(2);
    expect(filteredInit.length).toBeLessThan(initSlice.length);

    // Already-filtered init segment should pass through untouched (keepTrackIds === null).
    expect(filterFmp4InitSegment(filteredInit).keepTrackIds).toBeNull();

    // Selecting an alternate audio track keeps a distinct audio track ID and
    // preserves the track query param when rewriting manifests.
    const rewrittenTrack3 = rewriteHlsManifestForVod(
      manifest!,
      path.join(dir, 'MultiTrack.m3u8'),
      3,
    );
    expect(rewrittenTrack3).toContain('&hls=1&track=3');

    const { keepTrackIds: thirdAudioKeepIds } = filterFmp4InitSegment(
      initSlice,
      2,
    );
    expect(thirdAudioKeepIds).not.toBeNull();
    expect(thirdAudioKeepIds!.size).toBe(2);
    expect(thirdAudioKeepIds).not.toEqual(keepTrackIds);

    const { keepTrackIds: outOfBoundsFallback } = filterFmp4InitSegment(
      initSlice,
      99,
    );
    expect(outOfBoundsFallback).toEqual(keepTrackIds);

    // Verify moov contains only 2 trak boxes after filtering.
    let moovStart = -1;
    let moovEnd = -1;
    let cursor = 0;
    while (cursor + 8 <= filteredInit.length) {
      const size = filteredInit.readUInt32BE(cursor);
      const type = filteredInit.toString('ascii', cursor + 4, cursor + 8);
      if (size < 8) break;
      if (type === 'moov') {
        moovStart = cursor + 8;
        moovEnd = cursor + size;
        break;
      }
      cursor += size;
    }
    expect(moovStart).toBeGreaterThanOrEqual(0);
    let trakCount = 0;
    let childCursor = moovStart;
    while (childCursor + 8 <= moovEnd) {
      const size = filteredInit.readUInt32BE(childCursor);
      const type = filteredInit.toString(
        'ascii',
        childCursor + 4,
        childCursor + 8,
      );
      if (size < 8) break;
      if (type === 'trak') trakCount += 1;
      childCursor += size;
    }
    expect(trakCount).toBe(2);

    const segmentMatches = [
      ...rewritten.matchAll(/#EXT-X-BYTERANGE:(\d+)@(\d+)/g),
    ];
    expect(segmentMatches.length).toBeGreaterThanOrEqual(1);

    const outChunks: Buffer[] = [filteredInit];
    for (const segMatch of segmentMatches) {
      const segLen = Number(segMatch[1]);
      const segOffset = Number(segMatch[2]);
      const segSlice = rawBytes.subarray(segOffset, segOffset + segLen);
      const filteredSeg = filterFmp4MediaSegment(segSlice, keepTrackIds!);
      expect(filteredSeg.length).toBeLessThan(segSlice.length);
      outChunks.push(filteredSeg);
    }

    const filteredMp4 = path.join(dir, 'Filtered.mp4');
    await fs.promises.writeFile(filteredMp4, Buffer.concat(outChunks));

    // Confirm ffmpeg decodes the filtered multi-track->2-track MP4 cleanly without errors.
    await execFileAsync(ffmpegExe, [
      '-v',
      'error',
      '-i',
      filteredMp4,
      '-f',
      'null',
      '-',
    ]);
  }, 30000);

  test('normalizes tfhd base_data_offset to default-base-is-moof for single and multi-track fMP4', async () => {
    const ffmpegExe = path.resolve(
      process.cwd(),
      'release/app/node_modules/noobs/dist/bin/ffmpeg.exe',
    );
    expect(fs.existsSync(ffmpegExe)).toBe(true);

    const dir = await makeTempDir('wcr-hls-bdo-');
    const mp4Path = path.join(dir, 'BaseDataOffset.mp4');

    // Without +default_base_moof, Lavf writes tfhd flags 0x39 (base_data_offset),
    // matching libobs/noobs output.
    await execFileAsync(ffmpegExe, [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=2:size=320x240:rate=30',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=48000:cl=stereo:d=2',
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-g',
      '30',
      '-c:a',
      'aac',
      '-movflags',
      'frag_keyframe+empty_moov',
      mp4Path,
    ]);

    const manifest = await generateFmp4HlsManifest(
      mp4Path,
      path.basename(mp4Path),
    );
    expect(manifest).not.toBeNull();
    const mapMatch = manifest!.match(
      /#EXT-X-MAP:URI="[^"]+",BYTERANGE="(\d+)@(\d+)"/,
    );
    expect(mapMatch).not.toBeNull();

    const rawBytes = await fs.promises.readFile(mp4Path);
    const initSlice = rawBytes.subarray(
      Number(mapMatch![2]),
      Number(mapMatch![2]) + Number(mapMatch![1]),
    );
    const { buffer: initBuf, keepTrackIds } = filterFmp4InitSegment(initSlice);
    expect(keepTrackIds).toBeNull();

    const segmentMatches = [
      ...manifest!.matchAll(/#EXT-X-BYTERANGE:(\d+)@(\d+)/g),
    ];
    expect(segmentMatches.length).toBeGreaterThanOrEqual(2);

    const outChunks: Buffer[] = [initBuf];
    for (const segMatch of segmentMatches) {
      const segSlice = rawBytes.subarray(
        Number(segMatch[2]),
        Number(segMatch[2]) + Number(segMatch[1]),
      );
      const normalized = filterFmp4MediaSegment(segSlice, null);
      expect(normalized.length).toBe(segSlice.length - 16);

      // Verify both kept traf boxes cleared 0x000001 and set 0x020000.
      const moofSize = normalized.readUInt32BE(0);
      let pos = 8;
      let checkedTfhd = 0;
      while (pos + 8 <= moofSize) {
        const bSize = normalized.readUInt32BE(pos);
        const bType = normalized.toString('ascii', pos + 4, pos + 8);
        if (bType === 'traf') {
          let tPos = pos + 8;
          while (tPos + 8 <= pos + bSize) {
            const cSize = normalized.readUInt32BE(tPos);
            const cType = normalized.toString('ascii', tPos + 4, tPos + 8);
            if (cType === 'tfhd') {
              const tfhdFlags = normalized.readUInt32BE(tPos + 8) & 0x00ffffff;
              expect(tfhdFlags & 0x000001).toBe(0);
              expect(tfhdFlags & 0x020000).toBe(0x020000);
              checkedTfhd += 1;
            }
            tPos += cSize;
          }
        }
        pos += bSize;
      }
      expect(checkedTfhd).toBe(2);
      outChunks.push(normalized);
    }

    const outMp4 = path.join(dir, 'Normalized.mp4');
    await fs.promises.writeFile(outMp4, Buffer.concat(outChunks));
    await execFileAsync(ffmpegExe, [
      '-v',
      'error',
      '-i',
      outMp4,
      '-f',
      'null',
      '-',
    ]);
  }, 30000);

  test('serializes concurrent RemoteMetadataCache saves without ENOENT', async () => {
    const dir = await makeTempDir('wcr-cache-race-');
    const cachePath = path.join(dir, 'smb-metadata-cache.json');
    const cache = new RemoteMetadataCache(cachePath);

    cache.set('a.mp4', 'v1', {
      category: 'Manual' as never,
      duration: 10,
      start: 0,
      protected: false,
      result: true,
      flavour: 'Retail' as never,
      combatants: [],
      overrun: 0,
    });

    await Promise.all([cache.save(), cache.save(), cache.save(), cache.save()]);
    const savedRaw = await fs.promises.readFile(cachePath, 'utf-8');
    expect(JSON.parse(savedRaw)['a.mp4'].version).toBe('v1');
    expect(JSON.parse(savedRaw)['a.mp4'].metadata.duration).toBe(10);
  });
});
