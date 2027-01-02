import fs from 'fs';
import path from 'path';

export type MovedVodRedirect = {
  mp4RelPath?: string;
  m3u8RelPath?: string;
  mp4Path?: string;
  m3u8Path?: string;
  createdAt?: number;
};

/**
 * Look up a `.moved.json` marker written when a staged `LIVE/` stream moved
 * to its finalized character folder, resolving share-relative paths against
 * the viewer's own SMB root so different drive letters or UNC paths work.
 */
export const resolveMovedVodTarget = async (
  requestedPath: string,
): Promise<string | null> => {
  const ext = path.extname(requestedPath);
  const lowerExt = ext.toLowerCase();
  if (lowerExt !== '.mp4' && lowerExt !== '.m3u8') {
    return null;
  }

  const liveDir = path.dirname(requestedPath);
  const shareRoot = path.dirname(liveDir);
  const stem = path.basename(requestedPath, ext);
  const redirectPath = path.join(liveDir, `${stem}.moved.json`);

  try {
    const raw = await fs.promises.readFile(redirectPath, 'utf-8');
    const parsed = JSON.parse(raw) as MovedVodRedirect;
    const relTarget =
      lowerExt === '.m3u8' ? parsed.m3u8RelPath : parsed.mp4RelPath;

    if (relTarget && !path.isAbsolute(relTarget)) {
      const resolved = path.resolve(shareRoot, relTarget);
      const relCheck = path.relative(shareRoot, resolved);
      if (
        relCheck &&
        !relCheck.startsWith('..') &&
        !path.isAbsolute(relCheck)
      ) {
        return resolved;
      }
    }

    const legacyTarget =
      lowerExt === '.m3u8' ? parsed.m3u8Path : parsed.mp4Path;
    return legacyTarget && path.isAbsolute(legacyTarget) ? legacyTarget : null;
  } catch {
    return null;
  }
};

/**
 * Extract the filesystem path from a `vod://wcr/...` request URL, supporting
 * both query-encoded paths (`vod://wcr/?path=...`) and legacy path URLs, while
 * preserving Windows UNC prefixes (`\\server\share\...`).
 */
export const parseVodRequestPath = (rawUrl: string): string => {
  try {
    const parsed = new URL(rawUrl);
    const queryPath = parsed.searchParams.get('path');
    if (queryPath) {
      return queryPath.split('#')[0];
    }
  } catch {
    // Fall back to string slicing below.
  }

  const sliced = rawUrl.slice('vod://wcr/'.length);
  const decoded = decodeURIComponent(sliced)
    .split('#')[0] // Remove any timestamps, the frontend handles those.
    .split('?')[0]; // Instant replay uses a param as a cache buster.

  // Repair UNC paths if Chromium's standard URL normalization converted leading `\\`
  // into `//` or collapsed backslashes.
  if (
    process.platform === 'win32' &&
    decoded.startsWith('//') &&
    !decoded.startsWith('///')
  ) {
    return `\\\\${decoded.slice(2).replace(/\//g, '\\')}`;
  }

  return decoded;
};

/**
 * Rewrite relative `.mp4` URIs inside an `.m3u8` HLS playlist into absolute
 * `vod://wcr/?path=...` URLs so `hls.js` resolves byte-range fetches cleanly
 * regardless of local or UNC SMB directory prefixes.
 */
export const rewriteHlsManifestForVod = (
  manifestText: string,
  manifestPath: string,
  audioTrackIndex?: number,
): string => {
  const baseDir = path.dirname(manifestPath);
  const trackQuery =
    typeof audioTrackIndex === 'number' &&
    Number.isInteger(audioTrackIndex) &&
    audioTrackIndex >= 0
      ? `&track=${audioTrackIndex}`
      : '';

  const toVodUrl = (uri: string): string => {
    if (/^(vod|https?):\/\//i.test(uri)) {
      return uri;
    }
    const decoded = decodeURIComponent(uri);
    const targetPath = path.isAbsolute(decoded)
      ? decoded
      : path.join(baseDir, decoded);
    return `vod://wcr/?path=${encodeURIComponent(targetPath)}&hls=1${trackQuery}`;
  };

  return manifestText
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) {
        return line;
      }

      if (trimmed.startsWith('#EXT-X-MAP:')) {
        return line.replace(/URI="([^"]+)"/i, (_match, uri: string) => {
          return `URI="${toVodUrl(uri)}"`;
        });
      }

      if (trimmed.startsWith('#')) {
        return line;
      }

      return toVodUrl(trimmed);
    })
    .join('\n');
};
