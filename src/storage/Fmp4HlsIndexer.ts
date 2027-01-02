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

type ParsedTrakMeta = {
  box: BoxHeader;
  trackId: number;
  handlerType: string;
  enabled: boolean;
  tkhdOffset: number;
  tkhdHeaderSize: number;
};

const inspectTrakMeta = (
  buf: Buffer,
  trak: BoxHeader,
): ParsedTrakMeta | null => {
  const children = findChildBoxes(
    buf,
    trak.offset + trak.headerSize,
    trak.offset + trak.size,
  );
  let trackId = 0;
  let enabled = false;
  let handlerType = '';
  let tkhdOffset = 0;
  let tkhdHeaderSize = 0;

  for (const child of children) {
    if (child.type === 'tkhd') {
      const p = child.offset + child.headerSize;
      const end = child.offset + child.size;
      if (p + 24 <= end) {
        const version = buf.readUInt8(p);
        const flags = buf.readUInt32BE(p) & 0x00ffffff;
        enabled = (flags & 0x01) !== 0;
        trackId =
          version === 1 ? buf.readUInt32BE(p + 20) : buf.readUInt32BE(p + 12);
        tkhdOffset = child.offset;
        tkhdHeaderSize = child.headerSize;
      }
    } else if (child.type === 'mdia') {
      const mdiaChildren = findChildBoxes(
        buf,
        child.offset + child.headerSize,
        child.offset + child.size,
      );
      for (const mc of mdiaChildren) {
        if (mc.type === 'hdlr') {
          const p = mc.offset + mc.headerSize;
          if (p + 12 <= mc.offset + mc.size) {
            handlerType = buf.toString('ascii', p + 8, p + 12);
          }
        }
      }
    }
  }

  if (trackId <= 0) {
    return null;
  }

  return {
    box: trak,
    trackId,
    handlerType,
    enabled,
    tkhdOffset,
    tkhdHeaderSize,
  };
};

const rewriteMvexBox = (
  buf: Buffer,
  mvex: BoxHeader,
  keepTrackIds: Set<number>,
): Buffer => {
  const children = findChildBoxes(
    buf,
    mvex.offset + mvex.headerSize,
    mvex.offset + mvex.size,
  );
  const keptSlices: Buffer[] = [];
  for (const child of children) {
    if (child.type === 'trex') {
      const p = child.offset + child.headerSize;
      if (p + 8 <= child.offset + child.size) {
        const trackId = buf.readUInt32BE(p + 4);
        if (!keepTrackIds.has(trackId)) {
          continue;
        }
      }
    }
    keptSlices.push(buf.subarray(child.offset, child.offset + child.size));
  }

  const header = Buffer.from(
    buf.subarray(mvex.offset, mvex.offset + mvex.headerSize),
  );
  const payloadLen = keptSlices.reduce((sum, s) => sum + s.length, 0);
  const totalSize = header.length + payloadLen;
  header.writeUInt32BE(totalSize, 0);
  return Buffer.concat([header, ...keptSlices], totalSize);
};

/**
 * Chromium's MediaSource (MSE) rejects initialization segments that declare more
 * than one audio or video track (OBS/noobs writes up to 6 audio tracks by
 * default). When multiple tracks of a type exist, strip extra `trak`/`trex`
 * entries from `moov` so MSE receives a valid 1-video + 1-audio init segment.
 */
export const filterFmp4InitSegment = (
  buf: Buffer,
  preferredAudioTrackIndex = 0,
): { buffer: Buffer; keepTrackIds: Set<number> | null } => {
  const topBoxes = findChildBoxes(buf, 0, buf.length);
  const moov = topBoxes.find((b) => b.type === 'moov');
  if (!moov || moov.headerSize !== 8) {
    return { buffer: buf, keepTrackIds: null };
  }

  const moovChildren = findChildBoxes(
    buf,
    moov.offset + moov.headerSize,
    moov.offset + moov.size,
  );
  const parsedTraks = new Map<number, ParsedTrakMeta>();
  const videoTraks: ParsedTrakMeta[] = [];
  const audioTraks: ParsedTrakMeta[] = [];

  for (const child of moovChildren) {
    if (child.type !== 'trak') continue;
    const meta = inspectTrakMeta(buf, child);
    if (!meta) continue;
    parsedTraks.set(child.offset, meta);
    if (meta.handlerType === 'vide') {
      videoTraks.push(meta);
    } else if (meta.handlerType === 'soun') {
      audioTraks.push(meta);
    }
  }

  if (videoTraks.length <= 1 && audioTraks.length <= 1) {
    return { buffer: buf, keepTrackIds: null };
  }

  const keepTrackIds = new Set<number>();
  if (videoTraks.length > 0) {
    const primaryVideo = videoTraks.find((t) => t.enabled) ?? videoTraks[0];
    keepTrackIds.add(primaryVideo.trackId);
  }
  if (audioTraks.length > 0) {
    const primaryAudio =
      preferredAudioTrackIndex >= 0 &&
      preferredAudioTrackIndex < audioTraks.length
        ? audioTraks[preferredAudioTrackIndex]
        : (audioTraks.find((t) => t.enabled) ?? audioTraks[0]);
    keepTrackIds.add(primaryAudio.trackId);
  }

  const keptMoovChildren: Buffer[] = [];
  for (const child of moovChildren) {
    if (child.type === 'trak') {
      const meta = parsedTraks.get(child.offset);
      if (meta && !keepTrackIds.has(meta.trackId)) {
        continue;
      }
      const slice = Buffer.from(
        buf.subarray(child.offset, child.offset + child.size),
      );
      if (meta && !meta.enabled && meta.tkhdOffset >= child.offset) {
        const relFlagsPos =
          meta.tkhdOffset - child.offset + meta.tkhdHeaderSize;
        if (relFlagsPos + 4 <= slice.length) {
          const val = slice.readUInt32BE(relFlagsPos);
          slice.writeUInt32BE(val | 0x01, relFlagsPos);
        }
      }
      keptMoovChildren.push(slice);
    } else if (child.type === 'mvex' && child.headerSize === 8) {
      keptMoovChildren.push(rewriteMvexBox(buf, child, keepTrackIds));
    } else {
      keptMoovChildren.push(
        buf.subarray(child.offset, child.offset + child.size),
      );
    }
  }

  const moovHeader = Buffer.from(
    buf.subarray(moov.offset, moov.offset + moov.headerSize),
  );
  const moovPayloadLen = keptMoovChildren.reduce((s, b) => s + b.length, 0);
  moovHeader.writeUInt32BE(moovHeader.length + moovPayloadLen, 0);
  const newMoov = Buffer.concat([moovHeader, ...keptMoovChildren]);

  const outBoxes = topBoxes.map((b) =>
    b.offset === moov.offset
      ? newMoov
      : buf.subarray(b.offset, b.offset + b.size),
  );
  return { buffer: Buffer.concat(outBoxes), keepTrackIds };
};

const stripTfhdBaseDataOffset = (
  trafBuf: Buffer,
  trafBox: BoxHeader,
  tfhdBox: BoxHeader,
): Buffer | null => {
  if (tfhdBox.headerSize !== 8 || trafBox.headerSize !== 8) {
    return null;
  }
  const relTfhdStart = tfhdBox.offset - trafBox.offset;
  const relPayloadStart = relTfhdStart + tfhdBox.headerSize;
  if (relPayloadStart + 16 > relTfhdStart + tfhdBox.size) {
    return null;
  }

  const versionAndFlags = trafBuf.readUInt32BE(relPayloadStart);
  const newVersionAndFlags = (versionAndFlags & ~0x000001) | 0x020000;

  // Layout of tfhd payload: [version+flags (4)] [track_ID (4)] [base_data_offset (8)] [...rest]
  const beforeBdo = trafBuf.subarray(0, relPayloadStart + 8);
  const afterBdo = trafBuf.subarray(relPayloadStart + 16);
  const out = Buffer.concat([beforeBdo, afterBdo]);

  // Update version+flags, tfhd box size (-8), and parent traf box size (-8).
  out.writeUInt32BE(newVersionAndFlags >>> 0, relPayloadStart);
  out.writeUInt32BE(tfhdBox.size - 8, relTfhdStart);
  out.writeUInt32BE(trafBox.size - 8, 0);
  return out;
};

const rewriteMoofBox = (
  buf: Buffer,
  moof: BoxHeader,
  keepTrackIds: Set<number> | null,
): Buffer | null => {
  if (moof.headerSize !== 8) {
    return null;
  }

  const moofChildren = findChildBoxes(
    buf,
    moof.offset + moof.headerSize,
    moof.offset + moof.size,
  );
  let removedBytes = 0;
  let modified = false;
  const keptChildren: Array<{
    isTraf: boolean;
    slice: Buffer;
    useMoofBase: boolean;
  }> = [];

  for (const child of moofChildren) {
    if (child.type !== 'traf') {
      keptChildren.push({
        isTraf: false,
        slice: buf.subarray(child.offset, child.offset + child.size),
        useMoofBase: false,
      });
      continue;
    }

    const trafChildren = findChildBoxes(
      buf,
      child.offset + child.headerSize,
      child.offset + child.size,
    );
    let trackId = 0;
    let tfhdBox: BoxHeader | null = null;
    let hasBaseDataOffset = false;

    for (const tc of trafChildren) {
      if (tc.type === 'tfhd') {
        tfhdBox = tc;
        const p = tc.offset + tc.headerSize;
        if (p + 8 <= tc.offset + tc.size) {
          const flags = buf.readUInt32BE(p) & 0x00ffffff;
          hasBaseDataOffset = (flags & 0x000001) !== 0;
          trackId = buf.readUInt32BE(p + 4);
        }
        break;
      }
    }

    if (keepTrackIds && trackId > 0 && !keepTrackIds.has(trackId)) {
      removedBytes += child.size;
      modified = true;
      continue;
    }

    let trafSlice: Buffer = Buffer.from(
      buf.subarray(child.offset, child.offset + child.size),
    );
    let useMoofBase = !hasBaseDataOffset;

    // Normalize tfhd base_data_offset (0x01) -> default-base-is-moof (0x020000):
    // hls.js's getSampleData ignores base_data_offset when reading tfhd.default_sample_duration,
    // and stripped moofs break file-absolute offsets in MSE.
    if (hasBaseDataOffset && tfhdBox) {
      const stripped = stripTfhdBaseDataOffset(trafSlice, child, tfhdBox);
      if (stripped) {
        trafSlice = stripped;
        removedBytes += 8;
        modified = true;
        useMoofBase = true;
      }
    }

    keptChildren.push({
      isTraf: true,
      slice: trafSlice,
      useMoofBase,
    });
  }

  if (!modified) {
    return null;
  }

  if (removedBytes > 0) {
    for (const entry of keptChildren) {
      if (!entry.isTraf || !entry.useMoofBase) {
        continue;
      }
      const trafChildren = findChildBoxes(entry.slice, 8, entry.slice.length);
      for (const tc of trafChildren) {
        if (tc.type !== 'trun') continue;
        const p = tc.offset + tc.headerSize;
        if (p + 12 <= tc.offset + tc.size) {
          const flags = entry.slice.readUInt32BE(p) & 0x00ffffff;
          if ((flags & 0x000001) !== 0) {
            const oldDataOffset = entry.slice.readInt32BE(p + 8);
            entry.slice.writeInt32BE(oldDataOffset - removedBytes, p + 8);
          }
        }
      }
    }
  }

  const moofHeader = Buffer.from(
    buf.subarray(moof.offset, moof.offset + moof.headerSize),
  );
  moofHeader.writeUInt32BE(moof.size - removedBytes, 0);
  return Buffer.concat([moofHeader, ...keptChildren.map((c) => c.slice)]);
};

/**
 * Rewrite `moof+mdat` media fragments for MSE/hls.js playback: strip
 * non-selected `traf` boxes (when `keepTrackIds` is set), normalize
 * `tfhd` `base_data_offset` to `default-base-is-moof`, and shift
 * `trun.data_offset` by the removed `moof` byte count.
 */
export const filterFmp4MediaSegment = (
  buf: Buffer,
  keepTrackIds: Set<number> | null,
): Buffer => {
  const topBoxes = findChildBoxes(buf, 0, buf.length);
  let anyChanged = false;
  const outBoxes = topBoxes.map((b) => {
    if (b.type === 'moof') {
      const rewritten = rewriteMoofBox(buf, b, keepTrackIds);
      if (rewritten) {
        anyChanged = true;
        return rewritten;
      }
    }
    return buf.subarray(b.offset, b.offset + b.size);
  });

  return anyChanged ? Buffer.concat(outBoxes) : buf;
};
