import VideoCorrelator from '../../renderer/VideoCorrelator';
import { isSameViewpoint } from '../../renderer/rendererutils';
import { Flavour, RendererVideo } from '../../main/types';
import { VideoCategory } from '../../types/VideoCategory';

const makeVideo = (
  videoName: string,
  cloud: boolean,
  playerName: string,
  uniqueHash = 'hash-1',
  start = 1700000000000,
): RendererVideo => ({
  videoName,
  videoSource: cloud ? `cloud/${videoName}.mp4` : `disk/${videoName}.mp4`,
  mtime: start,
  category: VideoCategory.Raids,
  duration: 180,
  overrun: 0,
  start,
  result: false,
  flavour: Flavour.Retail,
  cloud,
  uniqueId: `${videoName}-${cloud ? 'cloud' : 'disk'}`,
  uniqueHash,
  multiPov: [],
  isProtected: false,
  combatants: [],
  player: {
    _GUID: `Player-1-${playerName}`,
    _name: playerName,
    _realm: 'Illidan',
  },
});

describe('VideoCorrelator', () => {
  test('produces fresh parent references without mutating input videos when a new viewpoint arrives', () => {
    const localVideo = makeVideo('boss-pull-local', false, 'Tank');
    const firstPass = VideoCorrelator.correlate([localVideo]);

    expect(firstPass).toHaveLength(1);
    expect(firstPass[0]).not.toBe(localVideo);
    expect(firstPass[0].multiPov).toHaveLength(0);

    const newCloudPov = makeVideo('boss-pull-healer', true, 'Healer');
    const secondPass = VideoCorrelator.correlate([localVideo, newCloudPov]);

    expect(secondPass).toHaveLength(1);
    expect(secondPass[0]).not.toBe(firstPass[0]);
    expect(secondPass[0].multiPov).toHaveLength(1);
    expect(secondPass[0].multiPov[0].videoName).toBe('boss-pull-healer');

    // Original input objects stay clean for repeated correlations across renders.
    expect(localVideo.multiPov).toHaveLength(0);
    expect(firstPass[0].multiPov).toHaveLength(0);
  });

  test('isSameViewpoint distinguishes separate boss pulls with identical hash/player while matching live/cloud counterparts', () => {
    const pull1 = makeVideo(
      'boss-pull-1',
      false,
      'Tank',
      'same-hash',
      1700000000000,
    );
    const pull2 = makeVideo(
      'boss-pull-2',
      false,
      'Tank',
      'same-hash',
      1700000300000,
    );
    const pull1Live = {
      ...makeVideo(
        'Tank-Illidan - obs - Boss',
        true,
        'Tank',
        'same-hash',
        1700000002000,
      ),
      live: true,
    };
    const pull1FinalCloud = makeVideo(
      'boss-pull-1',
      true,
      'Tank',
      'same-hash',
      1700000000000,
    );

    expect(isSameViewpoint(pull1, pull2)).toBe(false);
    expect(isSameViewpoint(pull1, pull1Live)).toBe(true);
    expect(isSameViewpoint(pull1, pull1FinalCloud)).toBe(true);
  });
});
