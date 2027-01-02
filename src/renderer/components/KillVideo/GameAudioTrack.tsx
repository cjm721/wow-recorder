import { useCallback, useState } from 'react';
import {
  AudioLines,
  AudioWaveform,
  Check,
  CloudOff,
  Loader2,
} from 'lucide-react';
import { KillVideoSegment } from 'main/types';
import { killVideoSegmentFade } from 'main/constants';
import { getLocalePhrase } from 'localisation/translations';
import { Language, Phrase } from 'localisation/phrases';
import { Tooltip } from '../Tooltip/Tooltip';
import { Popover, PopoverContent, PopoverTrigger } from '../Popover/Popover';
import Waveform from './Waveform';
import { useVideoWaveform } from './waveforms';
import {
  EditorState,
  fadeEnvelope,
  getDuration,
  getGameGain,
  getSegmentAudioTrack,
  getSegmentAudioTrackLabel,
  getSingleAudioIndex,
  resolveVideoAudioTrackCount,
  setSegmentAudioTrack,
} from './editor';
import { getClassColor } from './trackUtils';

interface GameAudioTrackProps {
  state: EditorState;
  pps: number; // Pixels per second.
  apply: (update: (prev: EditorState) => EditorState) => void;
  probedTrackCounts?: Record<string, number>;
  language: Language;
}

/**
 * The waveform of one span of a viewpoint's audio, tinted with the
 * player's class colour.
 */
const AudioBlock = (props: {
  segment: KillVideoSegment;
  start: number;
  stop: number;
  fade: boolean;
  gain: number;
  muted: boolean;
  pps: number;
  apply: (update: (prev: EditorState) => EditorState) => void;
  probedTrackCounts?: Record<string, number>;
  language: Language;
}) => {
  const {
    segment,
    start,
    stop,
    fade,
    gain,
    muted,
    pps,
    apply,
    probedTrackCounts,
    language,
  } = props;
  const { video } = segment;
  const [trackMenuOpen, setTrackMenuOpen] = useState(false);
  const trackCount = resolveVideoAudioTrackCount(video, probedTrackCounts);
  const activeTrack = getSegmentAudioTrack(segment, probedTrackCounts);
  const waveform = useVideoWaveform(video, activeTrack);
  const color = getClassColor(video);
  const width = (stop - start) * pps;
  const trackPlaceholder = getLocalePhrase(
    language,
    Phrase.AudioTrackLabelPlaceholder,
  );
  const activeTrackLabel = getSegmentAudioTrackLabel(
    segment,
    activeTrack,
    trackPlaceholder,
  );

  const envelope = useCallback(
    (t: number) => fadeEnvelope(t - start, stop - start, killVideoSegmentFade),
    [start, stop],
  );

  let content = null;

  if (waveform.status === 'ready') {
    content = (
      <Waveform
        peaks={waveform.peaks}
        from={start}
        to={stop}
        color={color}
        gain={muted ? 1 : gain}
        envelope={fade ? envelope : undefined}
      />
    );
  } else if (waveform.status === 'loading') {
    // A pulse in the player's colour with a spinner, so it reads as on its
    // way rather than silent.
    content = (
      <div
        className="flex items-center justify-center w-full h-full animate-pulse"
        style={{ color: `${color}cc`, backgroundColor: `${color}14` }}
      >
        <Loader2 size={16} className="animate-spin" />
      </div>
    );
  } else {
    const cloud = waveform.status === 'cloud';

    const text = getLocalePhrase(language, Phrase.KillVideoWaveformError);

    // For a cloud video, the tooltip says why, and how to get one.
    const tooltip = cloud
      ? getLocalePhrase(language, Phrase.KillVideoWaveformCloud)
      : text;

    const Icon = cloud ? CloudOff : AudioWaveform;

    // A soft hatch in the player's colour says "nothing to show here"
    // without looking like a flat, silent waveform. The message only shows
    // when there's room, it's always on hover.
    content = (
      <Tooltip content={tooltip} interactiveTrigger>
        <div
          className="flex items-center justify-center gap-1.5 w-full h-full px-2"
          style={{
            color: `${color}cc`,
            backgroundImage: `repeating-linear-gradient(135deg, ${color}1f 0 6px, transparent 6px 12px)`,
          }}
        >
          <Icon size={14} className="flex-shrink-0" />
          {width > 240 && (
            <span className="text-[11px] font-medium truncate">{text}</span>
          )}
        </div>
      </Tooltip>
    );
  }

  return (
    <div
      className="absolute top-1 bottom-1 px-px"
      style={{ left: start * pps, width }}
    >
      <div
        className={[
          'relative h-full rounded-md overflow-hidden border',
          muted ? 'opacity-30' : '',
        ].join(' ')}
        style={{ backgroundColor: `${color}26`, borderColor: `${color}66` }}
      >
        {content}
        {trackCount > 1 && width > 28 && (
          <Popover open={trackMenuOpen} onOpenChange={setTrackMenuOpen}>
            <Tooltip
              open={trackMenuOpen ? false : undefined}
              content={`${getLocalePhrase(language, Phrase.AudioTracksButtonTooltip)}: ${activeTrackLabel}`}
              interactiveTrigger
            >
              <PopoverTrigger asChild>
                <button
                  type="button"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => e.stopPropagation()}
                  className="absolute top-1 left-1 z-10 inline-flex max-w-[calc(100%-8px)] items-center gap-1 rounded border border-white/15 bg-black/70 px-1.5 py-0.5 text-[10px] font-medium text-white hover:bg-black/90"
                >
                  <AudioLines size={10} className="flex-shrink-0" />
                  <span className="truncate">
                    {width > 88 ? activeTrackLabel : activeTrack + 1}
                  </span>
                </button>
              </PopoverTrigger>
            </Tooltip>
            <PopoverContent
              side="top"
              align="start"
              onMouseDown={(e) => e.stopPropagation()}
              className="w-52 p-1.5 bg-popover border-popover-border text-popover-foreground"
            >
              <div className="px-2 py-1 text-xs font-semibold border-b border-popover-border mb-1">
                {getLocalePhrase(language, Phrase.AudioTracksPopoverTitle)}
              </div>
              <div className="flex flex-col gap-0.5">
                {Array.from({ length: trackCount }, (_, idx) => {
                  const selected = idx === activeTrack;
                  const label = getSegmentAudioTrackLabel(
                    segment,
                    idx,
                    trackPlaceholder,
                  );

                  return (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => {
                        apply((s) => ({
                          ...s,
                          segments: setSegmentAudioTrack(
                            s.segments,
                            segment.id,
                            idx,
                            probedTrackCounts,
                          ),
                        }));
                        setTrackMenuOpen(false);
                      }}
                      className="flex items-center justify-between gap-2 rounded px-2 py-1 text-left text-xs hover:bg-accent hover:text-accent-foreground transition-colors"
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded border border-popover-border text-[10px] font-mono text-foreground-lighter">
                          {idx + 1}
                        </span>
                        <span className="truncate">{label}</span>
                      </span>
                      <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
                        {selected && <Check size={14} />}
                      </span>
                    </button>
                  );
                })}
              </div>
            </PopoverContent>
          </Popover>
        )}
      </div>
    </div>
  );
};

/**
 * What the game audio will sound like. Not edited directly, it follows the
 * viewpoints and the single player audio switch.
 */
const GameAudioTrack = (props: GameAudioTrackProps) => {
  const { state, pps, apply, probedTrackCounts, language } = props;
  const singleIndex = getSingleAudioIndex(state);
  const gain = getGameGain(state);
  const muted = state.gameMuted;

  const common = { gain, muted, pps, apply, probedTrackCounts, language };

  if (singleIndex !== -1) {
    // One player's audio all the way through, no fades.
    return (
      <div className="relative h-full">
        <AudioBlock
          segment={state.segments[singleIndex]}
          start={0}
          stop={getDuration(state.segments)}
          fade={false}
          {...common}
        />
      </div>
    );
  }

  return (
    <div className="relative h-full">
      {state.segments.map((seg) => (
        <AudioBlock
          key={seg.id}
          segment={seg}
          start={seg.start}
          stop={seg.stop}
          fade
          {...common}
        />
      ))}
    </div>
  );
};

export default GameAudioTrack;
