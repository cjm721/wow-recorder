import { Language } from '../../localisation/phrases';
import { Flavour, RendererVideo } from '../../main/types';
import VideoFilter from '../../renderer/VideoFilter';
import { VideoCategory } from '../../types/VideoCategory';

jest.mock('../../renderer/images', () => ({
  specImages: {},
  affixImages: {},
  classImages: {},
}));

const makeManualVideo = (
  overrides: Partial<RendererVideo> = {},
): RendererVideo => ({
  category: VideoCategory.Manual,
  duration: 90,
  overrun: 3,
  result: false,
  flavour: Flavour.Retail,
  combatants: [],
  videoName: 'manual-video',
  mtime: 1700000000000,
  videoSource: 'C:\\Recordings\\manual-video.mp4',
  isProtected: false,
  cloud: false,
  multiPov: [],
  uniqueId: 'manual-video-disk',
  ...overrides,
});

describe('VideoFilter Manual category', () => {
  test('omits Win/Loss suggestions and includes fileOwner tags for Manual recordings', () => {
    const aliceVideo = makeManualVideo({
      videoName: 'alice-manual',
      uniqueId: 'alice-disk',
      result: true,
      fileOwner: 'ROSEWILL\\Alice',
    });
    const bobVideo = makeManualVideo({
      videoName: 'bob-manual',
      uniqueId: 'bob-disk',
      result: false,
      fileOwner: 'ROSEWILL\\Bob',
    });

    const suggestions = VideoFilter.getCategorySuggestions(
      [aliceVideo, bobVideo],
      Language.ENGLISH,
    );
    const labels = suggestions.map((s) => s.label);

    expect(labels).not.toContain('Win');
    expect(labels).not.toContain('Loss');
    expect(labels).toContain('ROSEWILL\\Alice');
    expect(labels).toContain('ROSEWILL\\Bob');

    const aliceTag = suggestions
      .find((s) => s.label === 'ROSEWILL\\Alice')!
      .getAsTag();

    expect(
      new VideoFilter(
        aliceVideo,
        [aliceTag],
        { startDate: null, endDate: null },
        Language.ENGLISH,
      ).filter(),
    ).toBe(true);

    expect(
      new VideoFilter(
        bobVideo,
        [aliceTag],
        { startDate: null, endDate: null },
        Language.ENGLISH,
      ).filter(),
    ).toBe(false);
  });
});
