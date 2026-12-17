import fs from 'fs';

type BoxHeader = {
  type: string;
  offset: number;
  size: number;
  headerSize: number;
};

type TrackInfo = {
  trackId: number;
  timescale: number;
  handlerType: string;
  defaultSampleDuration: number;
};

type HlsSegment = {
  offset: number;
  length: number;
  duration: number;
};

const readBoxHeaderFromBuffer = (
  buf: Buffer,
  offset: number,
  limit: number,
): BoxHeader | null => {
  if (offset + 8 > limit) {
    return null;
  }

  const size32 = buf.readUInt32BE(offset);
  const type = buf.toString('ascii', offset + 4, offset + 8);
  let size = size32;
  let headerSize = 8;

  if (size32 === 1) {
    if (offset + 16 > limit) {
      return null;
    }
    size = Number(buf.readBigUInt64BE(offset + 8));
    headerSize = 16;
  } else if (size32 === 0) {
    size = limit - offset;
  }

  if (size < headerSize || offset + size > limit) {
    return null;
  }

  return { type, offset, size, headerSize };
};

const readBoxHeaderFromHandle = async (
  handle: fs.promises.FileHandle,
  offset: number,
  fileSize: number,
  scratch: Buffer,
): Promise<BoxHeader | null> => {
  if (offset + 8 > fileSize) {
    return null;
  }

  const toRead = Math.min(16, fileSize - offset);
  const { bytesRead } = await handle.read(scratch, 0, toRead, offset);
  if (bytesRead < 8) {
    return null;
  }

  const size32 = scratch.readUInt32BE(0);
  const type = scratch.toString('ascii', 4, 8);
  let size = size32;
  let headerSize = 8;

  if (size32 === 1) {
    if (bytesRead < 16) {
      return null;
    }
    size = Number(scratch.readBigUInt64BE(8));
    headerSize = 16;
  } else if (size32 === 0) {
    size = fileSize - offset;
  }

  if (size < headerSize || offset + size > fileSize) {
    return null;
  }

  return { type, offset, size, headerSize };
};

const findChildBoxes = (
  buf: Buffer,
  start: number,
  end: number,
): BoxHeader[] => {
  const boxes: BoxHeader[] = [];
  let pos = start;
  while (pos + 8 <= end) {
    const hdr = readBoxHeaderFromBuffer(buf, pos, end);
    if (!hdr) {
      break;
    }
    boxes.push(hdr);
    pos += hdr.size;
  }
  return boxes;
};

const parseMoovTracks = (moovBuf: Buffer): Map<number, TrackInfo> => {
  const tracks = new Map<number, TrackInfo>();
  const defaultDurations = new Map<number, number>();
  const moovChildren = findChildBoxes(moovBuf, 8, moovBuf.length);

  for (const child of moovChildren) {
    if (child.type === 'mvex') {
      const mvexChildren = findChildBoxes(
        moovBuf,
        child.offset + child.headerSize,
        child.offset + child.size,
      );
      for (const mChild of mvexChildren) {
        if (mChild.type === 'trex') {
          const p = mChild.offset + mChild.headerSize;
          if (p + 16 <= mChild.offset + mChild.size) {
            const trackId = moovBuf.readUInt32BE(p + 4);
            const defaultSampleDuration = moovBuf.readUInt32BE(p + 12);
            defaultDurations.set(trackId, defaultSampleDuration);
          }
        }
      }
    }
  }

  for (const child of moovChildren) {
    if (child.type !== 'trak') continue;

    const trakStart = child.offset + child.headerSize;
    const trakEnd = child.offset + child.size;
    const trakChildren = findChildBoxes(moovBuf, trakStart, trakEnd);

    let trackId = 0;
    let timescale = 0;
    let handlerType = '';

    for (const tc of trakChildren) {
      if (tc.type === 'tkhd') {
        const p = tc.offset + tc.headerSize;
        if (p + 24 <= tc.offset + tc.size) {
          const version = moovBuf.readUInt8(p);
          trackId =
            version === 1
              ? moovBuf.readUInt32BE(p + 20)
              : moovBuf.readUInt32BE(p + 12);
        }
      } else if (tc.type === 'mdia') {
        const mdiaChildren = findChildBoxes(
          moovBuf,
          tc.offset + tc.headerSize,
          tc.offset + tc.size,
        );
        for (const mc of mdiaChildren) {
          if (mc.type === 'mdhd') {
            const p = mc.offset + mc.headerSize;
            const version = moovBuf.readUInt8(p);
            const tsOffset = version === 1 ? p + 20 : p + 12;
            if (tsOffset + 4 <= mc.offset + mc.size) {
              timescale = moovBuf.readUInt32BE(tsOffset);
            }
          } else if (mc.type === 'hdlr') {
            const p = mc.offset + mc.headerSize;
            if (p + 12 <= mc.offset + mc.size) {
              handlerType = moovBuf.toString('ascii', p + 8, p + 12);
            }
          }
        }
      }
    }

    if (trackId > 0 && timescale > 0) {
      tracks.set(trackId, {
        trackId,
        timescale,
        handlerType,
        defaultSampleDuration: defaultDurations.get(trackId) ?? 0,
      });
    }
  }

  return tracks;
};

const pickPrimaryTrack = (tracks: Map<number, TrackInfo>): TrackInfo | null => {
  for (const track of tracks.values()) {
    if (track.handlerType === 'vide') {
      return track;
    }
  }
  const first = tracks.values().next();
  return first.done ? null : first.value;
};

const parseMoofDurationSec = (
  moofBuf: Buffer,
  tracks: Map<number, TrackInfo>,
  primaryTrack: TrackInfo,
): number => {
  const moofChildren = findChildBoxes(moofBuf, 8, moofBuf.length);
  let fallbackDurationSec = 0;

  for (const child of moofChildren) {
    if (child.type !== 'traf') continue;

    const trafChildren = findChildBoxes(
      moofBuf,
      child.offset + child.headerSize,
      child.offset + child.size,
    );

    let trackId = 0;
    let tfhdDefaultDuration = 0;
    let ticks = 0;

    for (const tc of trafChildren) {
      if (tc.type === 'tfhd') {
        const p = tc.offset + tc.headerSize;
        const end = tc.offset + tc.size;
        if (p + 8 > end) continue;

        const flags = moofBuf.readUInt32BE(p) & 0x00ffffff;
        trackId = moofBuf.readUInt32BE(p + 4);

        let cur = p + 8;
        if (flags & 0x000001) cur += 8; // base_data_offset
        if (flags & 0x000002) cur += 4; // sample_description_index
        if (flags & 0x000008 && cur + 4 <= end) {
          tfhdDefaultDuration = moofBuf.readUInt32BE(cur);
        }
      } else if (tc.type === 'trun') {
        const p = tc.offset + tc.headerSize;
        const end = tc.offset + tc.size;
        if (p + 8 > end) continue;

        const flags = moofBuf.readUInt32BE(p) & 0x00ffffff;
        const sampleCount = moofBuf.readUInt32BE(p + 4);
        let cur = p + 8;

        if (flags & 0x000001) cur += 4; // data_offset
        if (flags & 0x000004) cur += 4; // first_sample_flags

        const hasDuration = (flags & 0x000100) !== 0;
        const hasSize = (flags & 0x000200) !== 0;
        const hasFlags = (flags & 0x000400) !== 0;
        const hasCto = (flags & 0x000800) !== 0;

        const stride =
          (hasDuration ? 4 : 0) +
          (hasSize ? 4 : 0) +
          (hasFlags ? 4 : 0) +
          (hasCto ? 4 : 0);

        if (hasDuration) {
          for (let i = 0; i < sampleCount; i++) {
            const samplePos = cur + i * stride;
            if (samplePos + 4 > end) break;
            ticks += moofBuf.readUInt32BE(samplePos);
          }
        } else {
          const trackDefault = tracks.get(trackId)?.defaultSampleDuration ?? 0;
          const perSample = tfhdDefaultDuration || trackDefault;
          ticks += sampleCount * perSample;
        }
      }
    }

    const track = tracks.get(trackId);
    const timescale = track?.timescale ?? primaryTrack.timescale;
    if (ticks > 0 && timescale > 0) {
      const durationSec = ticks / timescale;
      if (trackId === primaryTrack.trackId) {
        return durationSec;
      }
      if (fallbackDurationSec === 0) {
        fallbackDurationSec = durationSec;
      }
    }
  }

  return fallbackDurationSec;
};

/**
 * Incrementally scans a growing fragmented MP4 up to a safe byte limit (bytes
 * already flushed to remote storage) and emits HLS v7 byte-range playlists
 * (`EVENT` while recording, `#EXT-X-ENDLIST` when complete).
 */
export class IncrementalFmp4Indexer {
  private scratch = Buffer.allocUnsafe(16);
  private offset = 0;
  private initEndOffset = 0;
  private tracks = new Map<number, TrackInfo>();
  private primaryTrack: TrackInfo | null = null;
  private segments: HlsSegment[] = [];
  private activeSeg: {
    offset: number;
    duration: number;
    hasMdat: boolean;
  } | null = null;
  private stoppedAtMfra = false;
  private invalid = false;

  public getSegmentCount(): number {
    return this.segments.length;
  }

  public isInitialized(): boolean {
    return this.initEndOffset > 0 && this.primaryTrack !== null;
  }

  public async scanUntil(
    handle: fs.promises.FileHandle,
    safeLimitOffset: number,
  ): Promise<boolean> {
    if (this.invalid || this.stoppedAtMfra || safeLimitOffset < 16) {
      return false;
    }

    const prevSegCount = this.segments.length;

    // 1. Scan top-level init boxes up to the first `moof`.
    if (!this.isInitialized()) {
      while (this.offset < safeLimitOffset) {
        const hdr = await readBoxHeaderFromHandle(
          handle,
          this.offset,
          safeLimitOffset,
          this.scratch,
        );
        if (!hdr) {
          return false;
        }

        if (hdr.type === 'moof') {
          this.initEndOffset = hdr.offset;
          if (!this.primaryTrack) {
            this.invalid = true;
            return false;
          }
          break;
        }

        if (hdr.type === 'moov') {
          if (hdr.size > 16 * 1024 * 1024) {
            this.invalid = true;
            return false;
          }
          const moovBuf = Buffer.allocUnsafe(hdr.size);
          const { bytesRead } = await handle.read(
            moovBuf,
            0,
            hdr.size,
            hdr.offset,
          );
          if (bytesRead !== hdr.size) {
            return false;
          }
          this.tracks = parseMoovTracks(moovBuf);
          this.primaryTrack = pickPrimaryTrack(this.tracks);
        }

        this.offset += hdr.size;
      }
    }

    if (!this.isInitialized() || !this.primaryTrack) {
      return false;
    }

    // 2. Scan `moof` + `mdat` fragment boxes completely within `safeLimitOffset`.
    while (this.offset < safeLimitOffset) {
      const hdr = await readBoxHeaderFromHandle(
        handle,
        this.offset,
        safeLimitOffset,
        this.scratch,
      );
      if (!hdr) {
        break;
      }

      if (hdr.type === 'mfra') {
        if (this.activeSeg && this.activeSeg.duration > 0) {
          this.segments.push({
            offset: this.activeSeg.offset,
            length: hdr.offset - this.activeSeg.offset,
            duration: this.activeSeg.duration,
          });
          this.activeSeg = null;
        }
        this.stoppedAtMfra = true;
        this.offset += hdr.size;
        break;
      }

      if (hdr.type === 'moof') {
        if (this.activeSeg && this.activeSeg.duration > 0) {
          this.segments.push({
            offset: this.activeSeg.offset,
            length: hdr.offset - this.activeSeg.offset,
            duration: this.activeSeg.duration,
          });
          this.activeSeg = null;
        }

        if (hdr.size > 16 * 1024 * 1024) {
          this.invalid = true;
          return false;
        }
        const moofBuf = Buffer.allocUnsafe(hdr.size);
        const { bytesRead } = await handle.read(
          moofBuf,
          0,
          hdr.size,
          hdr.offset,
        );
        if (bytesRead !== hdr.size) {
          break;
        }

        const duration = parseMoofDurationSec(
          moofBuf,
          this.tracks,
          this.primaryTrack,
        );
        if (duration > 0) {
          this.activeSeg = { offset: hdr.offset, duration, hasMdat: false };
        }
      } else if (hdr.type === 'mdat' && this.activeSeg) {
        this.activeSeg.hasMdat = true;
      }

      this.offset += hdr.size;

      // Commit completed moof+mdat fragment immediately so live viewers don't
      // wait for the next moof to flush before watching this second.
      if (this.activeSeg && this.activeSeg.hasMdat) {
        this.segments.push({
          offset: this.activeSeg.offset,
          length: this.offset - this.activeSeg.offset,
          duration: this.activeSeg.duration,
        });
        this.activeSeg = null;
      }
    }

    return this.segments.length > prevSegCount;
  }

  public finalizeTrailingSegment(): void {
    if (
      this.activeSeg &&
      this.activeSeg.duration > 0 &&
      this.offset > this.activeSeg.offset
    ) {
      this.segments.push({
        offset: this.activeSeg.offset,
        length: this.offset - this.activeSeg.offset,
        duration: this.activeSeg.duration,
      });
      this.activeSeg = null;
    }
  }

  public renderPlaylist(
    mp4FileName: string,
    options: { playlistType: 'VOD' | 'EVENT'; ended: boolean },
  ): string | null {
    if (this.initEndOffset <= 0 || this.segments.length === 0) {
      return null;
    }

    const encodedTarget = encodeURIComponent(mp4FileName);
    const maxDuration = this.segments.reduce(
      (max, seg) => Math.max(max, seg.duration),
      0,
    );
    const targetDuration = Math.max(1, Math.ceil(maxDuration));

    const lines = [
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      `#EXT-X-TARGETDURATION:${targetDuration}`,
      '#EXT-X-MEDIA-SEQUENCE:0',
      `#EXT-X-PLAYLIST-TYPE:${options.playlistType}`,
      `#EXT-X-MAP:URI="${encodedTarget}",BYTERANGE="${this.initEndOffset}@0"`,
    ];

    for (const seg of this.segments) {
      lines.push(`#EXTINF:${seg.duration.toFixed(6)},`);
      lines.push(`#EXT-X-BYTERANGE:${seg.length}@${seg.offset}`);
      lines.push(encodedTarget);
    }

    if (options.ended) {
      lines.push('#EXT-X-ENDLIST');
    }

    lines.push('');
    return lines.join('\n');
  }
}

/**
 * Scan a fragmented MP4 file on disk and emit an HLS v7 byte-range `.m3u8`
 * playlist referencing `mp4FileName` so remote players can stream and seek
 * without downloading the entire file. Returns `null` if the file is not a
 * valid fragmented MP4.
 */
export const generateFmp4HlsManifest = async (
  mp4Path: string,
  mp4FileName: string,
): Promise<string | null> => {
  const handle = await fs.promises.open(mp4Path, 'r');
  try {
    const stat = await handle.stat();
    if (stat.size < 16) {
      return null;
    }

    const indexer = new IncrementalFmp4Indexer();
    await indexer.scanUntil(handle, stat.size);
    indexer.finalizeTrailingSegment();
    return indexer.renderPlaylist(mp4FileName, {
      playlistType: 'VOD',
      ended: true,
    });
  } finally {
    await handle.close().catch(() => {});
  }
};
