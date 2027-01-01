import { ConfigurationSchema } from 'config/configSchema';
import { Phrase } from 'localisation/phrases';
import { getLocalePhrase } from 'localisation/translations';
import { CloudDownload, CloudUpload, Eye } from 'lucide-react';
import { AppState, CloudState } from 'main/types';
import { useEffect, useState } from 'react';
import Progress from 'renderer/components/Progress/Progress';
import Separator from 'renderer/components/Separator/Separator';
import { StatusLightVariant } from 'renderer/components/StatusLight/StatusLight';
import ExpandableStatusCard, { ExpandableProps } from './ExpandableStatusCard';
import StatusCardHeader from './StatusCardHeader';

type StatusProps = ExpandableProps & {
  appState: AppState;
  config: ConfigurationSchema;
};

const ipc = window.electron.ipcRenderer;

const CloudStatus = ({ appState, config, open, setOpen }: StatusProps) => {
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

  const isSmb = cloudStatus.provider === 'smb';
  const isSmbConnected =
    cloudStatus.enabled &&
    isSmb &&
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

  const remainingPollMs =
    isPollTimerActive && nextPollAt !== undefined
      ? Math.max(0, nextPollAt - now)
      : 0;
  const pollProgress =
    isPollTimerActive && pollIntervalMs > 0
      ? 1 - Math.min(1, remainingPollMs / pollIntervalMs)
      : 0;
  const remainingPollSec = Math.ceil(remainingPollMs / 1000);

  const busy =
    Boolean(cloudStatus.loading) ||
    cloudState.queuedDownloads > 0 ||
    cloudState.queuedUploads > 0;

  const getStatus = (): {
    title: Phrase;
    description: Phrase;
    variant: StatusLightVariant;
  } => {
    if (!cloudStatus.enabled) {
      return {
        title: Phrase.StatusTitleDisconnected,
        description: Phrase.StatusDescrDisconnected,
        variant: 'disconnected',
      };
    }

    if (isSmb) {
      if (!cloudStatus.authenticated || !cloudStatus.authorized) {
        return {
          title: Phrase.StatusTitleNotAuthorized,
          description: Phrase.StatusDescrInvalidPath,
          variant: 'error',
        };
      }

      return {
        title: Phrase.StatusTitleConnected,
        description: Phrase.StatusDescrConnected,
        variant: busy ? 'active' : 'connected',
      };
    }

    if (!cloudStatus.authenticated) {
      return {
        title: Phrase.StatusTitleNotAuthenticated,
        description: Phrase.StatusDescrNotAuthenticated,
        variant: 'error',
      };
    }

    if (!cloudStatus.authorized) {
      return cloudStatus.guild
        ? {
            title: Phrase.StatusTitleNotAuthorized,
            description: Phrase.StatusDescrNotAuthorized,
            variant: 'error',
          }
        : {
            title: Phrase.StatusTitleNoGuild,
            description: Phrase.StatusDescrNoGuild,
            variant: 'error',
          };
    }

    if (cloudStatus.migrated) {
      return {
        title: Phrase.StatusTitleMigrated,
        description: Phrase.StatusDescrMigrated,
        variant: 'error',
      };
    }

    return {
      title: Phrase.StatusTitleConnected,
      description: Phrase.StatusDescrConnected,
      variant: busy ? 'active' : 'connected',
    };
  };

  const { title, description, variant } = getStatus();

  const transfers = [
    {
      label: Phrase.CloudDownloading,
      Icon: CloudDownload,
      progress: cloudState.downloadProgress,
      queued: cloudState.queuedDownloads,
    },
    {
      label: Phrase.CloudUploading,
      Icon: CloudUpload,
      progress: cloudState.uploadProgress,
      queued: cloudState.queuedUploads,
    },
  ].filter((transfer) => transfer.queued > 0);

  // When expanded these are in the details instead.
  const showTransfers = (expanded: boolean) =>
    !expanded && transfers.length > 0;

  // Describes the connection in a sentence, with the values highlighted.
  const renderSummary = () => {
    const permissions = [
      cloudStatus.read && Phrase.PermissionReadLabel,
      cloudStatus.write && Phrase.PermissionWriteLabel,
      cloudStatus.del && Phrase.PermissionDeleteLabel,
    ]
      .filter((phrase) => phrase !== false)
      .map((phrase) => getLocalePhrase(language, phrase))
      .join(', ');

    const values: Record<string, string> = {
      '{guild}': cloudStatus.guild,
      '{user}': config.cloudAccountName,
      '{permissions}': permissions,
    };

    return (
      <p className="break-words text-xs text-popover-foreground/60">
        {getLocalePhrase(language, Phrase.CloudConnectionSummary)
          .split(/(\{\w+\})/)
          .map((part) =>
            part in values ? (
              <span
                key={part}
                className="font-semibold text-popover-foreground"
              >
                {values[part]}
              </span>
            ) : (
              part
            ),
          )}
      </p>
    );
  };

  const renderUsage = () => {
    const { usage, limit } = cloudStatus;
    const usageGB = Math.round(usage / 1024 ** 3);
    const limitGB = Math.round(limit / 1024 ** 3);
    const percent = limit > 0 ? Math.min(100, (100 * usage) / limit) : 0;

    return (
      <div className="flex flex-col gap-y-1.5 text-xs">
        <div className="flex justify-between gap-x-4">
          <span className="text-popover-foreground/60">
            {getLocalePhrase(language, Phrase.CloudUsageDescription)}
          </span>
          <span className="shrink-0 font-semibold tabular-nums">
            {usageGB}GB / {limitGB}GB
          </span>
        </div>
        <Progress value={percent} className="h-1.5" />
      </div>
    );
  };

  const renderTransferSummary = () => (
    <span className="flex shrink-0 flex-col justify-center gap-y-0.5 text-xs font-semibold text-foreground-lighter">
      {transfers.map(({ label, Icon, progress, queued }) => (
        <span key={label} className="flex items-center gap-x-0.5">
          <Icon size={16} />
          <span className="tabular-nums">{progress.toFixed(0)}%</span>
          {queued > 1 && (
            <span className="ml-0.5 text-[0.60rem] text-foreground">
              +{queued - 1}
            </span>
          )}
        </span>
      ))}
    </span>
  );

  const renderTransferDetails = () => (
    <>
      {transfers.length > 0 && <Separator />}
      {transfers.map(({ label, Icon, progress, queued }) => (
        <div key={label} className="flex flex-col gap-y-1.5 text-xs">
          <div className="flex items-center gap-x-1.5">
            <Icon size={14} />
            <span>{getLocalePhrase(language, label)}</span>
            {queued > 1 && (
              <span className="text-popover-foreground/60">+{queued - 1}</span>
            )}
            <span className="ml-auto tabular-nums">{progress.toFixed(0)}%</span>
          </div>
          <Progress value={progress} className="h-1.5" />
        </div>
      ))}
    </>
  );

  const renderConnectedDetails = () => {
    if (isSmb) {
      let fallbackStatusText = 'Inactive';
      if (cloudStatus.loading) {
        fallbackStatusText = 'Paused during scan';
      } else if (isPollTimerActive) {
        fallbackStatusText = `Active (${remainingPollSec}s / ${Math.round(pollIntervalMs / 1000)}s)`;
      }

      return (
        <>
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
          {renderTransferDetails()}
        </>
      );
    }

    return (
      <>
        {renderSummary()}
        {renderUsage()}
        {renderTransferDetails()}
      </>
    );
  };

  const renderSmbIndicators = () => {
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
      <>
        {showWatch && (
          <span
            title="SMB file watcher active"
            className="inline-flex items-center shrink-0 text-emerald-400/90"
          >
            <Eye size={14} />
          </span>
        )}
        {renderCircleIndicator()}
      </>
    );
  };

  const connected = title === Phrase.StatusTitleConnected;

  return (
    <ExpandableStatusCard
      open={open}
      setOpen={setOpen}
      variant={variant}
      renderHeader={(expanded, toggle) => (
        <StatusCardHeader
          expanded={expanded}
          toggle={toggle}
          label={getLocalePhrase(
            language,
            isSmb ? Phrase.StatusTitleSmb : Phrase.StatusTitlePro,
          )}
          labelExtra={renderSmbIndicators()}
          aside={showTransfers(expanded) && renderTransferSummary()}
        >
          <span className="truncate">{getLocalePhrase(language, title)}</span>
        </StatusCardHeader>
      )}
    >
      {connected ? (
        renderConnectedDetails()
      ) : (
        <p className="text-xs text-popover-foreground/60">
          {isSmb && cloudStatus.enabled && cloudStatus.error
            ? cloudStatus.error
            : getLocalePhrase(language, description)}
        </p>
      )}
    </ExpandableStatusCard>
  );
};

export default CloudStatus;
