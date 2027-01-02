import { ReactNode, useState } from 'react';
import { Slider } from '@mui/material';
import PlayArrowIcon from '@mui/icons-material/PlayArrow';
import PauseIcon from '@mui/icons-material/Pause';
import VolumeUpIcon from '@mui/icons-material/VolumeUp';
import VolumeDownIcon from '@mui/icons-material/VolumeDown';
import VolumeOffIcon from '@mui/icons-material/VolumeOff';
import VolumeMuteIcon from '@mui/icons-material/VolumeMute';
import FullscreenIcon from '@mui/icons-material/Fullscreen';
import { AudioLines, Check } from 'lucide-react';
import { getLocalePhrase } from 'localisation/translations';
import { Language, Phrase } from 'localisation/phrases';
import { Button } from '../Button/Button';
import { Tooltip } from '../Tooltip/Tooltip';
import { Popover, PopoverContent, PopoverTrigger } from '../Popover/Popover';
import { secToMmSs } from '../../rendererutils';

/**
 * The controls shared by the video players in the app: the main one, and
 * the preview in the kill video creator. Each player owns its state, these
 * only draw it.
 */

export const playbackRates = [0.25, 0.5, 1, 2];

/**
 * The playback rate after the current one, wrapping around.
 */
export const nextPlaybackRate = (current: number, forward = true) => {
  const index = playbackRates.indexOf(current);
  const n = playbackRates.length;
  return playbackRates[(index + (forward ? 1 : -1) + n) % n];
};

export const sliderBaseSx = {
  '& .MuiSlider-thumb': {
    color: 'white',
    width: '10px',
    height: '10px',
    '&:hover': {
      color: '#bb4220',
      boxShadow: 'none',
    },
  },
  '& .MuiSlider-track': {
    color: '#bb4220',
    height: '4px',
  },
  '& .MuiSlider-rail': {
    color: '#bb4220',
    height: '4px',
  },
  '& .MuiSlider-active': {
    color: '#bb4220',
  },
};

const iconSx = { color: 'white', fontSize: '22px' };

export const ControlBar = ({ children }: { children: ReactNode }) => (
  <div className="w-full h-10 flex flex-row justify-center items-center bg-background-dark-gradient-to border border-background-dark-gradient-to px-1 py-2 rounded-br-sm">
    {children}
  </div>
);

export const PlayPauseButton = (props: {
  playing: boolean;
  onClick: () => void;
}) => {
  const { playing, onClick } = props;

  return (
    <Button variant="ghost" size="xs" onClick={onClick}>
      {playing ? <PauseIcon sx={iconSx} /> : <PlayArrowIcon sx={iconSx} />}
    </Button>
  );
};

const VolumeIcon = (props: { volume: number; muted: boolean }) => {
  const { volume, muted } = props;
  if (muted) return <VolumeOffIcon sx={iconSx} />;
  if (volume === 0) return <VolumeMuteIcon sx={iconSx} />;
  if (volume < 0.5) return <VolumeDownIcon sx={iconSx} />;
  return <VolumeUpIcon sx={iconSx} />;
};

export const VolumeButton = (props: {
  volume: number;
  muted: boolean;
  onClick: () => void;
}) => {
  const { volume, muted, onClick } = props;

  return (
    <Button variant="ghost" size="xs" onClick={onClick}>
      <VolumeIcon volume={volume} muted={muted} />
    </Button>
  );
};

/**
 * Volume slider. Reports a volume from 0 to 1.
 */
export const VolumeSlider = (props: {
  volume: number;
  muted: boolean;
  onChange: (volume: number) => void;
}) => {
  const { volume, muted, onChange } = props;

  return (
    <Slider
      sx={{ m: 1, width: '75px', ...sliderBaseSx }}
      value={muted ? 0 : volume * 100}
      onChange={(_event, value) => {
        if (typeof value === 'number') onChange(value / 100);
      }}
      valueLabelFormat={Math.round}
      valueLabelDisplay="auto"
      onKeyDown={(e) => {
        e.preventDefault();
      }}
    />
  );
};

export const ProgressText = (props: {
  progress: number;
  duration: number;
  unknownDuration?: boolean;
  liveLabel?: string;
}) => {
  const { progress, duration, unknownDuration, liveLabel } = props;
  const max = unknownDuration ? '--:--' : secToMmSs(duration);

  return (
    <div className="mx-1 flex items-center gap-x-1.5">
      {liveLabel && (
        <span className="inline-flex items-center gap-1 rounded bg-red-600/90 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-white">
          <span className="h-1.5 w-1.5 rounded-full bg-white animate-pulse" />
          {liveLabel}
        </span>
      )}
      <span className="whitespace-nowrap text-foreground-lighter text-[11px] font-semibold font-mono">
        {secToMmSs(progress)} / {max}
      </span>
    </div>
  );
};

export type AudioTrackOption = {
  index: number;
  label: string;
  enabled: boolean;
};

export const AudioTrackSelector = (props: {
  tracks: AudioTrackOption[];
  onToggleTrack: (index: number) => void;
  liveMode: boolean;
  language: Language;
}) => {
  const { tracks, onToggleTrack, liveMode, language } = props;
  const [open, setOpen] = useState(false);
  const disabled = tracks.length <= 1;

  if (disabled) {
    return (
      <Tooltip
        content={getLocalePhrase(language, Phrase.AudioTracksNoneAvailable)}
      >
        <div>
          <Button variant="ghost" size="xs" disabled>
            <AudioLines size={18} color="white" className="opacity-40" />
          </Button>
        </div>
      </Tooltip>
    );
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip
        open={open ? false : undefined}
        content={getLocalePhrase(language, Phrase.AudioTracksButtonTooltip)}
        interactiveTrigger
      >
        <PopoverTrigger asChild>
          <Button variant="ghost" size="xs">
            <AudioLines size={18} color="white" />
          </Button>
        </PopoverTrigger>
      </Tooltip>
      <PopoverContent
        side="top"
        align="start"
        className="w-60 p-2 bg-popover border-popover-border text-popover-foreground"
      >
        <div className="px-2 py-1 text-xs font-semibold border-b border-popover-border mb-1">
          {getLocalePhrase(language, Phrase.AudioTracksPopoverTitle)}
        </div>
        <div className="flex flex-col gap-0.5">
          {tracks.map((track) => (
            <button
              key={track.index}
              type="button"
              onClick={() => onToggleTrack(track.index)}
              className="flex items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-accent hover:text-accent-foreground transition-colors"
            >
              <span className="flex items-center gap-2 min-w-0">
                <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded border border-popover-border text-[10px] font-mono text-foreground-lighter">
                  {track.index + 1}
                </span>
                <span className="truncate">{track.label}</span>
              </span>
              <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
                {track.enabled && <Check size={14} />}
              </span>
            </button>
          ))}
        </div>
        {liveMode && (
          <div className="mt-1.5 border-t border-popover-border px-2 pt-1.5 text-[11px] text-foreground-lighter">
            {getLocalePhrase(language, Phrase.AudioTracksLiveSingleNote)}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
};

export const PlaybackRateButton = (props: {
  rate: number;
  onClick: () => void;
  language: Language;
}) => {
  const { rate, onClick, language } = props;

  return (
    <Tooltip content={getLocalePhrase(language, Phrase.PlaybackSpeedTooltip)}>
      <Button
        variant="ghost"
        size="xs"
        onClick={onClick}
        className="whitespace-nowrap text-foreground-lighter text-[11px] font-semibold font-mono"
      >
        {`${rate}x`}
      </Button>
    </Tooltip>
  );
};

export const FullscreenButton = (props: {
  onClick: () => void;
  language: Language;
}) => {
  const { onClick, language } = props;

  return (
    <Tooltip content={getLocalePhrase(language, Phrase.FullScreenTooltip)}>
      <Button variant="ghost" size="xs" onClick={onClick}>
        <FullscreenIcon sx={{ color: 'white' }} />
      </Button>
    </Tooltip>
  );
};
