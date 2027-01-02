import { spawn } from 'child_process';
import { promises as fspromise } from 'fs';
import path from 'path';
import { ffmpegPathAbs, ffprobePathAbs } from './VideoProcessQueue';
import { killVideoPeaksPerSecond } from './constants';

// Each waveform is its own ffmpeg process. They only decode the audio, so
// running many at once is fine, but cap it in case a raid has lots of
// viewpoints.
const maxConcurrent = 10;
let running = 0;
const waiting: Array<() => void> = [];

const acquire = async () => {
  if (running < maxConcurrent) {
    running++;
    return;
  }

  await new Promise<void>((resolve) => waiting.push(resolve));
};

const release = () => {
  const next = waiting.shift();

  if (next) {
    // Hand our slot straight to the next in line.
    next();
  } else {
    running--;
  }
};

/**
 * Get the peaks of the first audio track of a video on disk, for drawing a
 * waveform. Each peak is the loudest sample (0 to 1) in its slice of time,
 * at killVideoPeaksPerSecond slices per second.
 *
 * Resolves null if the waveform can't be generated. Only local MP4s are
 * accepted: reading a cloud video would mean downloading all of it.
 */
export const getAudioPeaks = async (
  videoPath: string,
  trackIndex = 0,
): Promise<number[] | null> => {
  if (path.extname(videoPath).toLowerCase() !== '.mp4') {
    console.warn('[AudioPeaks] Not an MP4', videoPath);
    return null;
  }

  try {
    await fspromise.access(videoPath);
  } catch {
    console.warn('[AudioPeaks] No such file', videoPath);
    return null;
  }

  await acquire();
  console.info('[AudioPeaks] Loading waveform for', videoPath);
  const started = Date.now();

  try {
    const peaks = await decodePeaks(videoPath, trackIndex);

    if (peaks) {
      console.info(
        '[AudioPeaks] Loaded waveform for',
        videoPath,
        `in ${Date.now() - started}ms`,
      );
    }

    return peaks;
  } finally {
    release();
  }
};

const decodePeaks = (
  videoPath: string,
  trackIndex = 0,
): Promise<number[] | null> => {
  // Mono at a low sample rate is plenty for a waveform, and keeps the
  // amount of data piped back to us small.
  const sampleRate = 8000;
  const samplesPerPeak = sampleRate / killVideoPeaksPerSecond;
  const safeTrack =
    Number.isInteger(trackIndex) && trackIndex >= 0 ? trackIndex : 0;

  const args = [
    ['-v', 'error'],
    ['-i', videoPath],
    ['-map', `0:a:${safeTrack}`],
    ['-ac', '1'],
    ['-ar', `${sampleRate}`],
    ['-f', 's16le'],
    ['pipe:1'],
  ].flat();

  return new Promise((resolve) => {
    const peaks: number[] = [];
    let peak = 0;
    let count = 0;

    // A chunk can end half way through a sample.
    let leftover: Buffer | null = null;

    const proc = spawn(ffmpegPathAbs, args, { windowsHide: true });

    proc.stdout.on('data', (chunk: Buffer) => {
      const data: Buffer = leftover ? Buffer.concat([leftover, chunk]) : chunk;
      const usable = data.length - (data.length % 2);

      for (let i = 0; i < usable; i += 2) {
        const sample = Math.abs(data.readInt16LE(i)) / 32768;
        if (sample > peak) peak = sample;
        count++;

        if (count === samplesPerPeak) {
          peaks.push(peak);
          peak = 0;
          count = 0;
        }
      }

      leftover = usable < data.length ? data.subarray(usable) : null;
    });

    let stderr = '';

    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    proc.on('error', (err) => {
      console.error('[AudioPeaks] Failed to run ffmpeg', String(err));
      resolve(null);
    });

    proc.on('close', (code) => {
      if (code !== 0 && /matches no streams/i.test(stderr)) {
        // The recording has no audio track: a flat line, not a failure.
        console.info('[AudioPeaks] No audio track in', videoPath);
        resolve([]);
        return;
      }

      if (code !== 0) {
        console.error('[AudioPeaks] ffmpeg failed', videoPath, code, stderr);
        resolve(null);
        return;
      }

      if (count > 0) peaks.push(peak);
      resolve(peaks);
    });
  });
};

const audioTrackCountCache = new Map<string, Promise<number | null>>();

/**
 * Probe the actual number of audio streams in a local or remote video file via
 * ffprobe. Results are cached on success so repeated lookups avoid respawning.
 */
export const probeAudioTrackCount = async (
  videoPath: string,
): Promise<number | null> => {
  if (!videoPath) {
    return null;
  }

  const existing = audioTrackCountCache.get(videoPath);
  if (existing) {
    return existing;
  }

  const task = (async () => {
    const isHttp = /^https?:\/\//i.test(videoPath);
    if (!isHttp) {
      try {
        await fspromise.access(videoPath);
      } catch {
        console.warn('[AudioPeaks] Cannot access file for probe', videoPath);
        return null;
      }
    }

    await acquire();
    try {
      return await new Promise<number | null>((resolve) => {
        const args = [
          '-v',
          'error',
          '-select_streams',
          'a',
          '-show_entries',
          'stream=index',
          '-of',
          'csv=p=0',
          videoPath,
        ];
        const proc = spawn(ffprobePathAbs, args, { windowsHide: true });
        let stdout = '';
        let stderr = '';

        proc.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString();
        });
        proc.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString();
        });
        proc.on('error', (err) => {
          console.error('[AudioPeaks] Failed to run ffprobe', String(err));
          resolve(null);
        });
        proc.on('close', (code) => {
          if (code !== 0) {
            console.error(
              '[AudioPeaks] ffprobe failed',
              videoPath,
              code,
              stderr,
            );
            resolve(null);
            return;
          }
          const streams = stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);
          resolve(streams.length);
        });
      });
    } finally {
      release();
    }
  })();

  audioTrackCountCache.set(videoPath, task);
  const result = await task;
  if (result === null) {
    audioTrackCountCache.delete(videoPath);
  }
  return result;
};
