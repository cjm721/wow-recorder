import {
  getAudioTrackCount,
  getKillVideoFilter,
  getKillVideoInputs,
  getKillVideoOutputTrackCount,
} from '../../main/killVideoGraph';
import { Flavour, KillVideoQueueItem, RendererVideo } from '../../main/types';
import {
  getSegmentAudioTrack,
  getSegmentAudioTrackLabel,
  resolveVideoAudioTrackCount,
  setSegmentAudioTrack,
} from '../../renderer/components/KillVideo/editor';
import { VideoCategory } from '../../types/VideoCategory';

const makeVideo = (
  name: string,
  overrides: Partial<RendererVideo> = {},
): RendererVideo => ({
  category: VideoCategory.Raids,
  duration: 120,
  overrun: 5,
  result: true,
  flavour: Flavour.Retail,
  combatants: [],
  videoName: name,
  mtime: 1700000000000,
  videoSource: `C:\\Recordings\\${name}.mp4`,
  isProtected: false,
  cloud: false,
  multiPov: [],
  uniqueId: `${name}-disk`,
  audioTrackCount: 6,
  ...overrides,
});

const makeItem = (
  overrides: Partial<KillVideoQueueItem> = {},
): KillVideoQueueItem => ({
  uuid: 'kill-uuid',
  width: 1920,
  height: 1080,
  fps: 60,
  segments: [
    {
      id: 'seg-1',
      video: makeVideo('pov-a'),
      start: 0,
      stop: 30,
      audioTrack: 2,
    },
    {
      id: 'seg-2',
      video: makeVideo('pov-b'),
      start: 30,
      stop: 60,
      audioTrack: 1,
    },
  ],
  audio: {
    segmentIndex: -1,
    gameVolume: 1,
    musicVolume: 0.2,
    songs: [],
  },
  ...overrides,
});

describe('killVideoGraph per-segment audio track selection', () => {
  test('uses selected audioTrack per segment when splicing audio', () => {
    const item = makeItem();
    const inputs = getKillVideoInputs(item);
    const filter = getKillVideoFilter(item, inputs);

    expect(filter).toContain('[0:a:2]atrim=start=0:end=30');
    expect(filter).toContain('[a0_0];');
    expect(filter).toContain('[1:a:1]atrim=start=30:end=60');
    expect(filter).toContain('[a1_0];');
    expect(filter).toContain('[a0_0][a1_0]concat=n=2:v=0:a=1[game0];');
    // Auxiliary tracks 1..5 remain mapped from their corresponding streams.
    expect(filter).toContain('[0:a:1]atrim=start=0:end=30');
    expect(filter).toContain('[1:a:2]atrim=start=30:end=60');
  });

  test('uses selected audioTrack on the chosen source segment in single-audio mode', () => {
    const item = makeItem({
      audio: {
        segmentIndex: 1,
        gameVolume: 0.8,
        musicVolume: 0.2,
        songs: [],
      },
    });
    const inputs = getKillVideoInputs(item);
    const filter = getKillVideoFilter(item, inputs);

    expect(filter).toContain('[1:a:1]asetpts=PTS-STARTPTS[game0];');
    expect(filter).toContain('[game0]volume=0.8[a0];');
  });

  test('clamps out-of-range audioTrack back to stream 0 for legacy single-track videos', () => {
    const item = makeItem({
      segments: [
        {
          id: 'legacy-seg',
          video: makeVideo('legacy', { audioTrackCount: 1 }),
          start: 0,
          stop: 30,
          audioTrack: 4,
        },
      ],
    });
    const inputs = getKillVideoInputs(item);
    const filter = getKillVideoFilter(item, inputs);

    expect(filter).toContain('[0:a:0]atrim=start=0:end=30');
    expect(filter).not.toContain('[0:a:4]');
  });

  test('editor helpers clamp and resolve custom segment track labels', () => {
    const seg1 = {
      id: 'seg-1',
      video: makeVideo('pov-a', { audioTrackLabels: ['Game', 'Discord'] }),
      start: 0,
      stop: 30,
    };
    const seg2 = {
      id: 'seg-2',
      video: makeVideo('pov-b', { audioTrackCount: 1 }),
      start: 30,
      stop: 60,
    };

    const updated = setSegmentAudioTrack([seg1, seg2], 'seg-1', 1);
    expect(getSegmentAudioTrack(updated[0])).toBe(1);
    expect(getSegmentAudioTrack(updated[1])).toBe(0);

    const clampedLegacy = setSegmentAudioTrack(updated, 'seg-2', 5);
    expect(getSegmentAudioTrack(clampedLegacy[1])).toBe(0);

    expect(getSegmentAudioTrackLabel(updated[0], 1, 'Track {number}')).toBe(
      'Discord',
    );
    expect(getSegmentAudioTrackLabel(updated[0], 3, 'Track {number}')).toBe(
      'Track 4',
    );
  });

  test('limits KillVideo output tracks to assigned tracks saved in source metadata', () => {
    const item = makeItem({
      segments: [
        {
          id: 'seg-1',
          video: makeVideo('pov-a', { audioTrackCount: 2 }),
          start: 0,
          stop: 30,
          audioTrack: 1,
        },
        {
          id: 'seg-2',
          video: makeVideo('pov-b', { audioTrackCount: 1 }),
          start: 30,
          stop: 60,
          audioTrack: 0,
        },
      ],
    });
    expect(getAudioTrackCount(item.segments[0].video)).toBe(2);
    expect(getKillVideoOutputTrackCount(item)).toBe(2);

    const filter = getKillVideoFilter(item, getKillVideoInputs(item));
    expect(filter).toContain('[a0_0]');
    expect(filter).toContain('[a0_1]');
    expect(filter).not.toContain('[a0_2]');
    expect(filter).not.toContain('[a2]');

    const noAudioItem = makeItem({
      segments: [
        {
          id: 'seg-silent',
          video: makeVideo('silent', { audioTrackCount: 0 }),
          start: 0,
          stop: 30,
        },
      ],
    });
    expect(getKillVideoOutputTrackCount(noAudioItem)).toBe(0);
    const noAudioFilter = getKillVideoFilter(
      noAudioItem,
      getKillVideoInputs(noAudioItem),
    );
    expect(noAudioFilter).not.toContain('game0');

    const musicOnlyItem = makeItem({
      segments: noAudioItem.segments,
      audio: {
        segmentIndex: -1,
        gameVolume: 1,
        musicVolume: 0.2,
        songs: [{ path: 'C:\\song.mp3', start: 0, songStart: 0, songStop: 15 }],
      },
    });
    expect(getKillVideoOutputTrackCount(musicOnlyItem)).toBe(1);
    const musicOnlyFilter = getKillVideoFilter(
      musicOnlyItem,
      getKillVideoInputs(musicOnlyItem),
    );
    expect(musicOnlyFilter).toContain('[game][music]amix=inputs=2');
  });

  test('uses explicit or probed audioTrackCount without relying on appVersion', () => {
    const unprobed = makeVideo('old-fork', {
      audioTrackCount: undefined,
      appVersion: '1.0.19',
    });
    expect(getAudioTrackCount(unprobed)).toBe(1);
    expect(
      resolveVideoAudioTrackCount(unprobed, { [unprobed.videoSource]: 6 }),
    ).toBe(6);

    const probedSegment = {
      id: 'probed-seg',
      video: unprobed,
      start: 0,
      stop: 30,
      audioTrack: 3,
    };
    expect(
      getSegmentAudioTrack(probedSegment, { [unprobed.videoSource]: 6 }),
    ).toBe(3);
  });
});
