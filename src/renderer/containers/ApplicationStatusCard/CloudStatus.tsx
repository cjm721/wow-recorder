import { Phrase } from 'localisation/phrases';
import { getLocalePhrase } from 'localisation/translations';
import { CloudDownload, CloudUpload } from 'lucide-react';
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

  const statusLightsClasses = 'w-1.5 h-full rounded-l-md rounded-r-none';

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

      description = (
        <div className="flex flex-col gap-y-2">
          <h2 className="text-sm font-semibold">{status}</h2>
          <Separator className="my-1" />
          <p className="text-xs text-popover-foreground/60 break-all">
            {cloudStatus.guild}
          </p>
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
              cloudStatus.loading ? 'pt-1.5 pb-2.5' : 'py-2'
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

            {cloudStatus.loading && (
              <span className="text-[11px] leading-tight text-foreground-lighter/80 whitespace-nowrap overflow-hidden text-ellipsis">
                {cloudStatus.loadingText || 'Loading files...'}
              </span>
            )}
          </div>
          {(cloudState.queuedDownloads > 0 || cloudState.queuedUploads > 0) && (
            <div className="flex flex-col shrink-0 my-[8px] mr-3 items-end justify-center text-popover-foreground font-semibold text-sm transition-all hover:text-popover-foreground gap-y-[2px]">
              {renderDownloadIcon()}
              {renderUploadIcon()}
            </div>
          )}
          {cloudStatus.loading && (
            <div className="absolute bottom-0 left-1.5 right-0 h-[3px] bg-white/10 overflow-hidden rounded-br-md">
              {typeof cloudStatus.loadingProgress === 'number' ? (
                <div
                  className="h-full bg-blue-accent transition-all duration-150"
                  style={{
                    width: `${Math.max(4, Math.min(100, cloudStatus.loadingProgress))}%`,
                  }}
                />
              ) : (
                <div className="h-full w-full bg-blue-accent/70 animate-pulse" />
              )}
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
