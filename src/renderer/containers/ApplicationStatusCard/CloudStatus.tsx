import { Phrase } from 'localisation/phrases';
import { getLocalePhrase } from 'localisation/translations';
import { CloudDownload, CloudUpload, Eye } from 'lucide-react';
import { AppState, CloudState } from 'main/types';
import { Dispatch, SetStateAction, useEffect, useState } from 'react';
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from 'renderer/components/HoverCard/HoverCard';
import Separator from 'renderer/components/Separator/Separator';
import StatusLight, {
  StatusLightVariant,
} from 'renderer/components/StatusLight/StatusLight';

type StatusProps = {
  appState: AppState;
  setPreviewEnabled: Dispatch<SetStateAction<boolean>>;
};

const ipc = window.electron.ipcRenderer;

const CloudStatus = ({ appState, setPreviewEnabled }: StatusProps) => {
  const { cloudStatus, language } = appState;

  const [cloudState, setCloudState] = useState<CloudState>({
    uploadProgress: 0,
    downloadProgress: 0,
    queuedUploads: 0,
    queuedDownloads: 0,
  });

  useEffect(() => {
    ipc.on('updateUploadProgress', (progress) => {
      setCloudState((prevState) => ({
        ...prevState,
        uploadProgress: progress as number,
      }));
    });

    ipc.on('updateDownloadProgress', (progress) => {
      setCloudState((prevState) => ({
        ...prevState,
        downloadProgress: progress as number,
      }));
    });

    ipc.on('updateDownloadQueueLength', (queued) => {
      setCloudState((prevState) => ({
        ...prevState,
        queuedDownloads: queued as number,
      }));
    });

    ipc.on('updateUploadQueueLength', (queued) => {
      setCloudState((prevState) => ({
        ...prevState,
        queuedUploads: queued as number,
      }));
    });

    return () => {
      ipc.removeAllListeners('updateUploadProgress');
      ipc.removeAllListeners('updateDownloadProgress');
      ipc.removeAllListeners('updateDownloadQueueLength');
      ipc.removeAllListeners('updateUploadQueueLength');
    };
  }, []);

  const [now, setNow] = useState(() => Date.now());

  const isSmbConnected =
    cloudStatus.enabled &&
    cloudStatus.provider === 'smb' &&
    cloudStatus.authenticated &&
    cloudStatus.authorized;

  const pollIntervalMs = cloudStatus.pollIntervalMs ?? 0;
  const nextPollAt = cloudStatus.nextPollAt;
  const isPollTimerActive =
    isSmbConnected && pollIntervalMs > 0 && typeof nextPollAt === 'number';

  useEffect(() => {
    if (!isPollTimerActive) {
      return undefined;
    }

    const id = setInterval(() => {
      setNow(Date.now());
    }, 250);

    return () => clearInterval(id);
  }, [isPollTimerActive, nextPollAt]);

  const statusLightsClasses = 'w-1.5 h-full rounded-l-md rounded-r-none';

  const remainingPollMs =
    isPollTimerActive && nextPollAt !== undefined
      ? Math.max(0, nextPollAt - now)
      : 0;
  const pollProgress =
    isPollTimerActive && pollIntervalMs > 0
      ? 1 - Math.min(1, remainingPollMs / pollIntervalMs)
      : 0;
  const remainingPollSec = Math.ceil(remainingPollMs / 1000);

  let status: string;
  let variant: StatusLightVariant;
  let description = <></>;

  if (!cloudStatus.enabled) {
    status = getLocalePhrase(language, Phrase.StatusTitleDisconnected);
    variant = 'disconnected';

    description = (
      <div className="flex flex-col gap-y-2">
        <h2 className="text-sm font-semibold">{status}</h2>
        <Separator className="my-1" />
        <p className="text-xs text-popover-foreground/60">
          {getLocalePhrase(language, Phrase.StatusDescrDisconnected)}
        </p>
      </div>
    );
  } else if (cloudStatus.provider === 'smb') {
    if (!cloudStatus.authenticated || !cloudStatus.authorized) {
      variant = 'error';
      status = getLocalePhrase(language, Phrase.StatusTitleNotAuthorized);

      description = (
        <div className="flex flex-col gap-y-2">
          <h2 className="text-sm font-semibold">{status}</h2>
          <Separator className="my-1" />
          <p className="text-xs text-popover-foreground/60">
            {cloudStatus.error ||
              getLocalePhrase(language, Phrase.StatusDescrInvalidPath)}
          </p>
        </div>
      );
    } else {
      variant =
        cloudStatus.loading ||
        cloudState.queuedDownloads > 0 ||
        cloudState.queuedUploads > 0
          ? 'active'
          : 'connected';
      status = getLocalePhrase(language, Phrase.StatusTitleConnected);

      let fallbackStatusText = 'Inactive';
      if (cloudStatus.loading) {
        fallbackStatusText = 'Paused during scan';
      } else if (isPollTimerActive) {
        fallbackStatusText = `Active (${remainingPollSec}s / ${Math.round(pollIntervalMs / 1000)}s)`;
      }

      description = (
        <div className="flex flex-col gap-y-2">
          <h2 className="text-sm font-semibold">{status}</h2>
          <Separator className="my-1" />
          <p className="text-xs text-popover-foreground/60 break-all">
            {cloudStatus.guild}
          </p>
          <div className="text-xs text-popover-foreground/75 flex flex-col gap-y-0.5">
            {cloudStatus.loading && (
              <span>{cloudStatus.loadingText || 'Scanning share...'}</span>
            )}
            <span>
              File watcher: {cloudStatus.watchActive ? 'Active' : 'Inactive'}
            </span>
            <span>Fallback timer: {fallbackStatusText}</span>
          </div>
        </div>
      );
    }
  } else if (!cloudStatus.authenticated) {
    variant = 'error';
    status = getLocalePhrase(language, Phrase.StatusTitleNotAuthenticated);

    description = (
      <div className="flex flex-col gap-y-2">
        <h2 className="text-sm font-semibold">{status}</h2>
        <Separator className="my-1" />
        <p className="text-xs text-popover-foreground/60">
          {getLocalePhrase(language, Phrase.StatusDescrNotAuthenticated)}
        </p>
      </div>
    );
  } else if (!cloudStatus.authorized) {
    variant = 'error';
    status = cloudStatus.guild
      ? getLocalePhrase(language, Phrase.StatusTitleNotAuthorized)
      : getLocalePhrase(language, Phrase.StatusTitleNoGuild);

    description = (
      <div className="flex flex-col gap-y-2">
        <h2 className="text-sm font-semibold">{status}</h2>
        <Separator className="my-1" />
        <p className="text-xs text-popover-foreground/60">
          {status === getLocalePhrase(language, Phrase.StatusTitleNotAuthorized)
            ? getLocalePhrase(language, Phrase.StatusDescrNotAuthorized)
            : getLocalePhrase(language, Phrase.StatusDescrNoGuild)}
        </p>
      </div>
    );
  } else if (cloudStatus.migrated) {
    variant = 'error';
    status = getLocalePhrase(language, Phrase.StatusTitleMigrated);

    description = (
      <div className="flex flex-col gap-y-2">
        <h2 className="text-sm font-semibold">{status}</h2>
        <Separator className="my-1" />
        <p className="text-xs text-popover-foreground/60">
          {getLocalePhrase(language, Phrase.StatusDescrMigrated)}
        </p>
      </div>
    );
  } else {
    variant =
      cloudState.queuedDownloads > 0 || cloudState.queuedUploads > 0
        ? 'active'
        : 'connected';
    status = getLocalePhrase(language, Phrase.StatusTitleConnected);

    description = (
      <div className="flex flex-col gap-y-2">
        <h2 className="text-sm font-semibold">{status}</h2>
        <Separator className="my-1" />
        <p className="text-xs text-popover-foreground/60">
          {getLocalePhrase(language, Phrase.StatusDescrConnected)}
        </p>
      </div>
    );
  }

  const renderUploadIcon = () => {
    if (cloudState.queuedUploads < 1) return <></>;
    return (
      <div className="inline-flex gap-x-[2px] text-xs text-foreground-lighter">
        <CloudUpload size={16} />
        {cloudState.uploadProgress.toFixed(0)}%
        <span className="text-[0.60rem] text-foreground mx-[2px]">
          {cloudState.queuedUploads > 1 && `+${cloudState.queuedUploads - 1}`}
        </span>
      </div>
    );
  };

  const renderDownloadIcon = () => {
    if (cloudState.queuedDownloads < 1) return <></>;
    return (
      <div className="inline-flex gap-x-[2px] text-xs text-foreground-lighter">
        <CloudDownload size={16} />
        {cloudState.downloadProgress.toFixed(0)}%
        <span className="text-[0.60rem] text-foreground mx-[2px]">
          {cloudState.queuedDownloads > 1 &&
            `+${cloudState.queuedDownloads - 1}`}
        </span>
      </div>
    );
  };

  const renderBottomRow = () => {
    const showWatch = isSmbConnected && Boolean(cloudStatus.watchActive);
    const showScan = Boolean(cloudStatus.loading);
    const showPoll = !showScan && isPollTimerActive;

    if (!showWatch && !showPoll && !showScan) {
      return null;
    }

    const radius = 7;
    const circumference = 2 * Math.PI * radius;

    const renderCircleIndicator = () => {
      let progress = 0;
      let strokeColor = 'hsl(var(--blue-accent))';
      let titleText = '';
      let label: string | null = null;
      let spinning = false;
      let transitionDuration = '200ms';

      if (showScan) {
        const hasDeterminate = typeof cloudStatus.loadingProgress === 'number';
        progress = hasDeterminate
          ? Math.max(0, Math.min(1, (cloudStatus.loadingProgress ?? 0) / 100))
          : 0.3;
        strokeColor = 'hsl(var(--error-foreground))';
        titleText = cloudStatus.loadingText || 'Scanning share...';
        label = hasDeterminate
          ? `${Math.round(cloudStatus.loadingProgress ?? 0)}%`
          : null;
        spinning = !hasDeterminate;
        transitionDuration = '150ms';
      } else if (showPoll) {
        progress = pollProgress;
        titleText = `Fallback poll in ${remainingPollSec}s`;
      } else {
        return null;
      }

      const dashOffset = circumference * (1 - progress);

      return (
        <span
          title={titleText}
          className="inline-flex items-center shrink-0 gap-1 text-[11px] leading-none text-foreground-lighter tabular-nums"
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 20 20"
            aria-hidden="true"
            className={spinning ? 'animate-spin' : undefined}
          >
            <circle
              cx="10"
              cy="10"
              r={radius}
              fill="none"
              stroke="rgba(255, 255, 255, 0.22)"
              strokeWidth="2.5"
            />
            {progress > 0 && (
              <circle
                cx="10"
                cy="10"
                r={radius}
                fill="none"
                stroke={strokeColor}
                strokeWidth="2.5"
                strokeLinecap={progress > 0.03 ? 'round' : 'butt'}
                strokeDasharray={circumference}
                strokeDashoffset={dashOffset}
                transform="rotate(-90 10 10)"
                style={{
                  transition: `stroke-dashoffset ${transitionDuration} linear`,
                }}
              />
            )}
          </svg>
          {label && <span>{label}</span>}
        </span>
      );
    };

    return (
      <div className="flex items-center gap-2 min-w-0 pt-0.5">
        {showWatch && (
          <span
            title="SMB file watcher active"
            className="inline-flex items-center shrink-0 text-emerald-400/90"
          >
            <Eye size={14} />
          </span>
        )}
        {renderCircleIndicator()}
      </div>
    );
  };

  const hasTransfers =
    cloudState.queuedDownloads > 0 || cloudState.queuedUploads > 0;
  const hasSmbIndicators =
    isSmbConnected && (Boolean(cloudStatus.watchActive) || isPollTimerActive);

  return (
    <HoverCard
      openDelay={300}
      onOpenChange={(open) => setPreviewEnabled(!open)}
    >
      <HoverCardTrigger asChild>
        <div className="w-full h-full flex relative rounded-md border-t border-[rgba(255,255,255,10%)] hover:cursor-pointer">
          <StatusLight
            wrapperClasses={`${statusLightsClasses} shrink-0`}
            foregroundClasses={`border-none ${statusLightsClasses}`}
            variant={variant}
          />
          <div
            className={`ml-4 mr-2 font-sans flex flex-1 flex-col justify-around min-w-0 ${
              cloudStatus.loading || hasSmbIndicators ? 'pt-1.5 pb-2' : 'py-2'
            }`}
          >
            <span className="text-foreground-lighter font-bold text-xs leading-4 drop-shadow-sm opacity-60 hover:text-foreground-lighter whitespace-nowrap overflow-hidden text-ellipsis">
              {getLocalePhrase(
                language,
                cloudStatus.provider === 'smb'
                  ? Phrase.StatusTitleSmb
                  : Phrase.StatusTitlePro,
              )}
            </span>

            <span className="text-popover-foreground font-semibold text-sm leading-5 transition-all hover:text-popover-foreground whitespace-nowrap overflow-hidden text-ellipsis">
              {status}
            </span>

            {renderBottomRow()}
          </div>
          {hasTransfers && (
            <div className="flex flex-col shrink-0 my-[8px] mr-3 items-end justify-center text-popover-foreground font-semibold text-sm transition-all hover:text-popover-foreground gap-y-[2px]">
              {renderDownloadIcon()}
              {renderUploadIcon()}
            </div>
          )}
        </div>
      </HoverCardTrigger>
      <HoverCardContent className="w-[300px] mx-4">
        {description}
      </HoverCardContent>
    </HoverCard>
  );
};

export default CloudStatus;
