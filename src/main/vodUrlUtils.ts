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
