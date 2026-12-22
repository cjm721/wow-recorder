import {
  Clapperboard,
  ClockArrowDown,
  Cog,
  Dice2,
  Dice3,
  Dice5,
  FileText,
  Goal,
  HardHat,
  CircleFadingPlay,
  MonitorCog,
  Radio,
  CircleStop,
  Sword,
  Swords,
  CirclePlay,
  RefreshCw,
} from 'lucide-react';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faDungeon, faDragon } from '@fortawesome/free-solid-svg-icons';
import {
  ActivityStatus,
  CombatLoggingStatus,
  AppState,
  ErrorReport,
  InstantReplayState,
  ManualUpdateCheckResult,
  MicStatus,
  Pages,
  RecStatus,
  SaveStatus,
} from 'main/types';
import {
  Dispatch,
  RefObject,
  SetStateAction,
  useEffect,
  useRef,
  useState,
} from 'react';
import { ConfigurationSchema } from 'config/configSchema';
import {
  getLocaleCategoryLabel,
  getLocalePhrase,
} from 'localisation/translations';
import { VideoCategory } from '../types/VideoCategory';
import { setConfigValue } from './useSettings';
import { getCategoryIndex } from './rendererutils';
import Menu from './components/Menu';
import Separator from './components/Separator/Separator';
import TestButton from './TestButton';
import DiscordButton from './DiscordButton';
import ApplicationStatusCard from './containers/ApplicationStatusCard/ApplicationStatusCard';
import { ScrollArea } from './components/ScrollArea/ScrollArea';
import UpdateNotifier from './containers/UpdateNotifier/UpdateNotifier';
import CloudStatusCard from './containers/ApplicationStatusCard/CloudStatusCard';
import { Phrase } from 'localisation/phrases';
import PatreonButton from './PatreonButton';
import { Button } from './components/Button/Button';
import Switch from './components/Switch/Switch';
import { Tooltip } from './components/Tooltip/Tooltip';
import DiagnosticsDialog from './DiagnosticsDialog';
import { Input } from './components/Input/Input';
import { cn } from './components/utils';
import { useToast } from './components/Toast/useToast';

const ipc = window.electron.ipcRenderer;

interface IProps {
  recorderStatus: RecStatus;
  replayBufferSeconds: number;
  videoCounters: Record<VideoCategory, number>;
  appState: AppState;
  setAppState: React.Dispatch<React.SetStateAction<AppState>>;
  persistentProgressRef: RefObject<number>;
  error: string;
  micStatus: MicStatus;
  errorReports: ErrorReport[];
  savingStatus: SaveStatus;
  config: ConfigurationSchema;
  updateAvailable: boolean;
  recorderCategory: VideoCategory | undefined;
  activityStatus: ActivityStatus | null;
  combatLoggingStatus: CombatLoggingStatus;
  setPreviewEnabled: Dispatch<SetStateAction<boolean>>;
  instantReplayState: InstantReplayState;
  setInstantReplayState: Dispatch<SetStateAction<InstantReplayState>>;
  onToggleLocalPlus: (enabled: boolean) => void;
  onToggleRelevantCharacters: (enabled: boolean) => void;
  onChangeDaysOldFilter: (daysOld: number | null) => void;
}

const SideMenu = (props: IProps) => {
  const {
    recorderStatus,
    replayBufferSeconds,
    recorderCategory,
    videoCounters,
    appState,
    setAppState,
    persistentProgressRef,
    error,
    micStatus,
    errorReports,
    savingStatus,
    config,
    updateAvailable,
    activityStatus,
    combatLoggingStatus,
    setPreviewEnabled,
    instantReplayState,
    setInstantReplayState,
    onToggleLocalPlus,
    onToggleRelevantCharacters,
    onChangeDaysOldFilter,
  } = props;

  const [appVersion, setAppVersion] = useState<string>();
  const [checkingForUpdate, setCheckingForUpdate] = useState(false);
  const { category, language } = appState;
  const { toast } = useToast();
  const lastManualStartStopClickRef = useRef(0);
  const lastSaveReplayClickRef = useRef(0);

  const showInstallUpdateToast = () => {
    const updateToast = toast({
      title: getLocalePhrase(language, Phrase.UpdateAvailableTitle),
      description: getLocalePhrase(language, Phrase.UpdateAvailableText),
      duration: 60000,
      action: (
        <div className="flex gap-2">
          <Button
            onClick={() => {
              updateToast.dismiss();
              ipc.sendMessage('doAppUpdate', []);
            }}
          >
            {getLocalePhrase(language, Phrase.UpdateAvailableInstallButtonText)}
          </Button>
          <Button variant="secondary" onClick={() => updateToast.dismiss()}>
            {getLocalePhrase(language, Phrase.UpdateAvailableRemindButtonText)}
          </Button>
        </div>
      ),
    });
  };

  const handleCheckForUpdates = async () => {
    if (checkingForUpdate) {
      return;
    }

    if (updateAvailable) {
      showInstallUpdateToast();
      return;
    }

    setCheckingForUpdate(true);

    try {
      const result = (await ipc.invoke(
        'checkForUpdates',
        [],
      )) as ManualUpdateCheckResult;

      switch (result.status) {
        case 'ready':
          showInstallUpdateToast();
          break;
        case 'checking':
          break;
        case 'update-available':
          toast({
            title: getLocalePhrase(
              language,
              Phrase.UpdateCheckDownloadingTitle,
            ),
            description: `${getLocalePhrase(language, Phrase.UpdateCheckDownloadingText)} (v${result.version})`,
          });
          break;
        case 'up-to-date':
          toast({
            title: getLocalePhrase(language, Phrase.UpdateCheckUpToDateTitle),
            description: getLocalePhrase(
              language,
              Phrase.UpdateCheckUpToDateText,
            ),
          });
          break;
        case 'unavailable':
          toast({
            title: getLocalePhrase(language, Phrase.UpdateCheckFailedTitle),
            description: getLocalePhrase(
              language,
              Phrase.UpdateCheckUnavailableText,
            ),
          });
          break;
        case 'error':
          toast({
            variant: 'destructive',
            title: getLocalePhrase(language, Phrase.UpdateCheckFailedTitle),
            description: result.message,
          });
          break;
      }
    } catch (error) {
      toast({
        variant: 'destructive',
        title: getLocalePhrase(language, Phrase.UpdateCheckFailedTitle),
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setCheckingForUpdate(false);
    }
  };

  // Counts videos saved to each category while the app is open, so its
  // badge can briefly animate and make it clear where the video went.
  const [videoPulses, setVideoPulses] = useState<
    Partial<Record<VideoCategory, number>>
  >({});

  useEffect(() => {
    return ipc.on('videoSaved', (category: unknown) => {
      const cat = category as VideoCategory;

      setVideoPulses((prev) => {
        return { ...prev, [cat]: (prev[cat] ?? 0) + 1 };
      });
    });
  }, []);

  useEffect(() => {
    window.electron.ipcRenderer.on('updateVersionDisplay', (t: unknown) => {
      if (typeof t === 'string') {
        setAppVersion(
          t.replace(/^Warcraft Recorder(?:\s*-\s*CJ's Fork)?\s+v/i, ''),
        );
      }
    });
  }, []);

  useEffect(() => {
    // If the recording status changes, reset the last manual start/stop click time.
    lastManualStartStopClickRef.current = 0;
  }, [recorderStatus]);

  const renderManualStopStartButton = () => {
    const recordingOrReady =
      recorderStatus !== RecStatus.Recording &&
      recorderStatus !== RecStatus.ReadyToRecord;

    const recordingNonManual =
      recorderCategory && recorderCategory !== VideoCategory.Manual;

    const disabled =
      !config.manualRecord || // Disable the buttons if manual recording is disabled.
      recordingOrReady || // Disable if not recording or ready to record.
      recordingNonManual; // If recording something else don't show the stop button.

    if (disabled) {
      return <></>;
    }

    let icon = <CirclePlay size={20} />;
    let tooltip = getLocalePhrase(language, Phrase.StartManualRecordingTooltip);

    if (recorderStatus === RecStatus.Recording) {
      icon = <CircleStop size={20} />;
      tooltip = getLocalePhrase(language, Phrase.StopManualRecordingTooltip);
    }

    return (
      <Tooltip content={tooltip}>
        <Button
          size="sm"
          variant="ghost"
          className="ml-2 mr-1 p-1 h-6 w-6 hover:bg-secondary"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            // Drops spam clicks, only let one click per second.
            // Gets reset on recorder status change.
            const now = Date.now();
            if (now - lastManualStartStopClickRef.current < 1000) return;
            lastManualStartStopClickRef.current = now;
            ipc.toggleManualRecording();
          }}
        >
          {icon}
        </Button>
      </Tooltip>
    );
  };

  const renderStartFromBufferButton = () => {
    // Only shown while buffering with nothing being recorded, as otherwise
    // the buffer has already been converted to a recording.
    const hidden =
      !config.manualRecord || recorderStatus !== RecStatus.ReadyToRecord;

    if (hidden) {
      return <></>;
    }

    return (
      <Tooltip
        content={getLocalePhrase(language, Phrase.StartFromBufferTooltip)}
      >
        <Button
          size="sm"
          variant="ghost"
          className="mr-1 p-1 h-6 w-6 hover:bg-secondary"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            // Shares the debounce with the start/stop button, so a quick
            // double click can't start from the buffer and then stop.
            const now = Date.now();
            if (now - lastManualStartStopClickRef.current < 1000) return;
            lastManualStartStopClickRef.current = now;
            ipc.startManualFromReplayBuffer();
          }}
        >
          <CircleFadingPlay size={20} />
        </Button>
      </Tooltip>
    );
  };

  // Always MM:SS, e.g. "00:45" or "01:30".
  const formatBufferDuration = (secs: number) => {
    const mins = String(Math.floor(secs / 60)).padStart(2, '0');
    const rem = String(secs % 60).padStart(2, '0');
    return `${mins}:${rem}`;
  };

  const renderSaveBufferButton = () => {
    const recording =
      recorderStatus === RecStatus.Recording ||
      recorderStatus === RecStatus.Overrunning;

    const disabled = recorderStatus !== RecStatus.ReadyToRecord;

    let tooltip: string;

    if (recording) {
      tooltip = getLocalePhrase(language, Phrase.SaveReplayBufferDisabled);
    } else if (disabled) {
      // Not recording, but the buffer isn't running, e.g. WoW is closed.
      tooltip = getLocalePhrase(language, Phrase.SaveReplayBufferInactive);
    } else {
      tooltip = getLocalePhrase(
        language,
        Phrase.SaveReplayBufferTooltip,
      ).replace('{seconds}', String(replayBufferSeconds));
    }

    return (
      <Tooltip content={tooltip}>
        <div className="w-full h-full min-w-0">
          <Button
            type="button"
            variant="ghost"
            disabled={disabled}
            className={cn(
              // Override the Button defaults to match the menu items, and allow
              // the label to wrap as we only have half the row width.
              'justify-center gap-x-2 w-full h-full min-w-0 py-1 whitespace-normal transition-all',
              'text-foreground font-semibold font-sans',
              '[text-shadow:_0px_1px_1px_rgba(0,0,0,66)]',
              !disabled &&
                cn(
                  // Same glow and pulse as the active instant replay tab.
                  'hover:bg-card/60 cursor-pointer',
                  'text-[#bb4420] hover:text-[#bb4420]',
                  'drop-shadow-[0_0_6px_rgba(187,68,32,0.35)]',
                ),
            )}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              // Drops spam clicks, only let one click per second.
              const now = Date.now();
              if (now - lastSaveReplayClickRef.current < 1000) return;
              lastSaveReplayClickRef.current = now;
              ipc.saveReplayBuffer();
            }}
          >
            {/* Duration sits under the icon to leave the width for the label. */}
            <span className="flex flex-col items-center shrink-0">
              <ClockArrowDown size={20} />
              {!disabled && (
                <span className="text-[10px] leading-none opacity-75 font-mono tabular-nums mt-0.5">
                  {formatBufferDuration(replayBufferSeconds)}
                </span>
              )}
            </span>
            <span className="min-w-0 text-left leading-tight break-words">
              {getLocalePhrase(language, Phrase.SaveBufferLabel)}
            </span>
          </Button>
        </div>
      </Tooltip>
    );
  };

  const renderCategoryTab = (
    tabCategory: VideoCategory,
    tabIcon: string | React.ReactNode,
  ) => {
    const numTotalVideos = Object.values(videoCounters).reduce((t, v) => t + v);
    const numCategoryVideos = videoCounters[tabCategory];

    const hasSidebarFilter =
      appState.localPlusFilter ||
      appState.relevantCharactersFilter ||
      (appState.daysOldFilter !== null && appState.daysOldFilter > 0);

    const forceShowManual =
      !hasSidebarFilter &&
      tabCategory === VideoCategory.Manual &&
      config.manualRecord;

    if (
      (config.hideEmptyCategories || hasSidebarFilter) && // Hide empty categories is enabled or a sidebar filter is active.
      (numTotalVideos > 0 || hasSidebarFilter) && // Only hide categories if there are atleast some videos (or always when sidebar filter is active).
      !forceShowManual && // Always show manual if manual recording is enabled, it has buttons on it.
      numCategoryVideos < 1 // If this category has no videos, so hide it.
    ) {
      return <></>;
    }

    return (
      <Menu.Item value={tabCategory} className="py-[4px]">
        <Menu.Item.Icon>
          {typeof tabIcon === 'string' ? (
            <img
              src={tabIcon}
              alt={tabCategory}
              width="25"
              height="25"
              style={{ transform: 'translate(-15px, 0px)' }}
            />
          ) : (
            tabIcon
          )}
        </Menu.Item.Icon>
        {getLocaleCategoryLabel(language, tabCategory)}
        {tabCategory === VideoCategory.Manual && renderManualStopStartButton()}
        {tabCategory === VideoCategory.Manual && renderStartFromBufferButton()}
        <Menu.Item.Badge
          value={numCategoryVideos}
          pulse={videoPulses[tabCategory]}
        />
      </Menu.Item>
    );
  };

  const renderSettingsTab = () => {
    return (
      <Menu.Item value={Pages.Settings} className="py-[4px]">
        <Menu.Item.Icon>
          <Cog />
        </Menu.Item.Icon>
        {getLocalePhrase(language, Phrase.GeneralButtonText)}
      </Menu.Item>
    );
  };

  const renderSceneTab = () => {
    return (
      <Menu.Item value={Pages.SceneEditor} className="py-[4px]">
        <Menu.Item.Icon>
          <MonitorCog />
        </Menu.Item.Icon>
        {getLocalePhrase(language, Phrase.SceneButtonText)}
      </Menu.Item>
    );
  };

  const renderInstantReplayTab = () => {
    const disabled = !(
      instantReplayState.current || appState.page === Pages.InstantReplay
    );

    const spanClassName =
      'inline-flex items-center justify-center w-full min-w-0';
    let radioClassName = '';
    let textClassName =
      'font-semibold min-w-0 text-center leading-tight break-words ';

    if (!disabled) {
      radioClassName = 'text-[#bb4420]';
      textClassName += ' text-[#bb4420]';
      textClassName += ' drop-shadow-[0_0_6px_rgba(187,68,32,0.35)]';
    }

    const tooltip = disabled
      ? getLocalePhrase(language, Phrase.InstantReplayDisabled)
      : getLocalePhrase(language, Phrase.InstantReplayLabel);

    return (
      <Menu.Item
        value={Pages.InstantReplay}
        className="h-full px-2 py-1"
        disabled={disabled}
      >
        <Tooltip content={tooltip}>
          <span className={spanClassName}>
            <Radio className={cn('shrink-0', radioClassName)} />

            <span className={textClassName}>
              {getLocalePhrase(language, Phrase.InstantReplayLabel)}
            </span>
          </span>
        </Tooltip>
      </Menu.Item>
    );
  };

  const handleChangeCategory = (value: VideoCategory) => {
    const index = getCategoryIndex(value);
    setConfigValue('selectedCategory', index);
    persistentProgressRef.current = 0;

    setAppState((prevState) => {
      return {
        ...prevState,
        videoFilterTags: [],
        page: Pages.None,
        category: value,
        selectedVideos: [],
        multiPlayerMode: false,
        playing: false,
      };
    });
  };

  const handleChangePage = (newPage: Pages) => {
    persistentProgressRef.current = 0;

    if (
      newPage === Pages.InstantReplay &&
      appState.page !== Pages.InstantReplay
    ) {
      setInstantReplayState((prev) => {
        return {
          ...prev,
          open: prev.current,
        };
      });
    }

    setAppState((prevState) => {
      return {
        ...prevState,
        page: newPage,
      };
    });
  };

  const handleToggleLocalPlus = (enabled: boolean) => {
    onToggleLocalPlus(enabled);
  };

  const hasRelevantCharactersConfigured =
    (config.relevantCharacters || []).length > 0;

  const relevantCharactersToggleDisabled =
    !appState.relevantCharactersFilter && !hasRelevantCharactersConfigured;

  const handleToggleRelevantCharacters = (enabled: boolean) => {
    if (enabled && !hasRelevantCharactersConfigured) return;
    onToggleRelevantCharacters(enabled);
  };

  const mythicPlusIcon = <FontAwesomeIcon icon={faDungeon} size="xl" />;
  const raidsIcon = <FontAwesomeIcon icon={faDragon} size="lg" />;

  let versionTooltipPhrase = Phrase.CheckForUpdatesTooltip;
  if (checkingForUpdate) {
    versionTooltipPhrase = Phrase.CheckingForUpdatesTooltip;
  } else if (updateAvailable) {
    versionTooltipPhrase = Phrase.UpdateAvailableTooltip;
  }
  const versionTooltip = getLocalePhrase(language, versionTooltipPhrase);

  return (
    <div className="flex flex-col h-full bg-background w-[260px] shrink-0 px-4 items-center pt-4 pb-2">
      <ApplicationStatusCard
        recorderStatus={recorderStatus}
        activityStatus={activityStatus}
        error={error}
        micStatus={micStatus}
        errorReports={errorReports}
        savingStatus={savingStatus}
        config={config}
        appState={appState}
        combatLoggingStatus={combatLoggingStatus}
        setPreviewEnabled={setPreviewEnabled}
      />
      <CloudStatusCard
        appState={appState}
        setPreviewEnabled={setPreviewEnabled}
      />

      <ScrollArea
        className="w-full flex-1 min-h-0"
        withScrollIndicators={false}
      >
        <>
          <Separator />
          <div className="grid grid-cols-[1fr_auto_1fr] gap-x-1 w-full my-1">
            <Menu
              className="min-w-0"
              initialValue={
                appState.page === Pages.InstantReplay ? appState.page : false
              }
              onChange={handleChangePage}
            >
              {renderInstantReplayTab()}
            </Menu>
            <Separator
              orientation="vertical"
              className="h-auto self-stretch my-1.5"
            />
            {renderSaveBufferButton()}
          </div>
        </>

        <Menu
          initialValue={appState.page === Pages.None ? category : false}
          onChange={handleChangeCategory}
        >
          <Separator className="mb-4" />
          <Menu.Label>
            {getLocalePhrase(language, Phrase.RecordingsHeading)}
          </Menu.Label>
          {renderCategoryTab(VideoCategory.TwoVTwo, <Dice2 />)}
          {renderCategoryTab(VideoCategory.ThreeVThree, <Dice3 />)}
          {renderCategoryTab(VideoCategory.FiveVFive, <Dice5 />)}
          {renderCategoryTab(VideoCategory.Skirmish, <Sword />)}
          {renderCategoryTab(VideoCategory.SoloShuffle, <Swords />)}
          {renderCategoryTab(VideoCategory.MythicPlus, mythicPlusIcon)}
          {renderCategoryTab(VideoCategory.Raids, raidsIcon)}
          {renderCategoryTab(VideoCategory.Battlegrounds, <Goal />)}
          {renderCategoryTab(VideoCategory.Manual, <HardHat />)}
          {renderCategoryTab(VideoCategory.Clips, <Clapperboard />)}
        </Menu>
        <Separator className="my-5" />
        <div className="flex flex-col w-full gap-y-2">
          <Menu.Label>
            {getLocalePhrase(language, Phrase.TogglesHeading)}
          </Menu.Label>
          <Tooltip content={getLocalePhrase(language, Phrase.LocalPlusTooltip)}>
            <div
              role="button"
              tabIndex={0}
              onClick={() => handleToggleLocalPlus(!appState.localPlusFilter)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  handleToggleLocalPlus(!appState.localPlusFilter);
                }
              }}
              className="flex items-center justify-between px-4 py-1.5 w-full rounded-md hover:bg-secondary/40 cursor-pointer"
            >
              <span className="text-sm font-semibold text-foreground select-none">
                {getLocalePhrase(language, Phrase.LocalPlusLabel)}
              </span>
              <Switch
                checked={appState.localPlusFilter}
                onCheckedChange={handleToggleLocalPlus}
                onClick={(e) => e.stopPropagation()}
                className="h-5 w-9 [&>span]:h-4 [&>span]:w-4 [&>span]:data-[state=checked]:translate-x-4"
              />
            </div>
          </Tooltip>
          <Tooltip
            content={getLocalePhrase(
              language,
              relevantCharactersToggleDisabled
                ? Phrase.RelevantCharactersEmptyToggleTooltip
                : Phrase.RelevantCharactersToggleTooltip,
            )}
          >
            <div
              role="button"
              tabIndex={relevantCharactersToggleDisabled ? -1 : 0}
              onClick={() => {
                if (!relevantCharactersToggleDisabled) {
                  handleToggleRelevantCharacters(
                    !appState.relevantCharactersFilter,
                  );
                }
              }}
              onKeyDown={(e) => {
                if (
                  !relevantCharactersToggleDisabled &&
                  (e.key === 'Enter' || e.key === ' ')
                ) {
                  e.preventDefault();
                  handleToggleRelevantCharacters(
                    !appState.relevantCharactersFilter,
                  );
                }
              }}
              className={cn(
                'flex items-center justify-between px-4 py-1.5 w-full rounded-md',
                relevantCharactersToggleDisabled
                  ? 'opacity-50 cursor-not-allowed'
                  : 'hover:bg-secondary/40 cursor-pointer',
              )}
            >
              <span className="text-sm font-semibold text-foreground select-none whitespace-nowrap overflow-hidden text-ellipsis mr-2">
                {getLocalePhrase(language, Phrase.RelevantCharactersLabel)}
              </span>
              <Switch
                checked={appState.relevantCharactersFilter}
                disabled={relevantCharactersToggleDisabled}
                onCheckedChange={handleToggleRelevantCharacters}
                onClick={(e) => e.stopPropagation()}
                className="h-5 w-9 [&>span]:h-4 [&>span]:w-4 [&>span]:data-[state=checked]:translate-x-4"
              />
            </div>
          </Tooltip>
          <Tooltip
            content={getLocalePhrase(language, Phrase.DaysOldFilterTooltip)}
            interactiveTrigger
          >
            <div className="flex items-center justify-between px-4 py-1.5 w-full rounded-md">
              <span className="text-sm font-semibold text-foreground select-none whitespace-nowrap overflow-hidden text-ellipsis mr-2">
                {getLocalePhrase(language, Phrase.DaysOldFilterLabel)}
              </span>
              <Input
                type="text"
                inputMode="numeric"
                value={
                  appState.daysOldFilter !== null && appState.daysOldFilter > 0
                    ? String(appState.daysOldFilter)
                    : ''
                }
                placeholder={getLocalePhrase(
                  language,
                  Phrase.DaysOldFilterPlaceholder,
                )}
                onChange={(e) => {
                  const digits = e.target.value.replace(/\D+/g, '');
                  const parsed = digits ? parseInt(digits, 10) : 0;
                  onChangeDaysOldFilter(parsed > 0 ? parsed : null);
                }}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === 'Escape') {
                    onChangeDaysOldFilter(null);
                  }
                }}
                className="h-7 w-16 px-2 py-0 text-xs text-right tabular-nums shrink-0"
              />
            </div>
          </Tooltip>
        </div>
        <Separator className="my-5" />
        <Menu
          initialValue={
            appState.page === Pages.Settings ||
            appState.page === Pages.SceneEditor
              ? appState.page
              : false
          }
          onChange={handleChangePage}
        >
          <Menu.Label>
            {getLocalePhrase(language, Phrase.SettingsHeading)}
          </Menu.Label>
          {renderSettingsTab()}
          {renderSceneTab()}
        </Menu>
      </ScrollArea>
      <div className="mt-auto w-full">
        <Separator className="mb-4" />
        <div className="flex items-center justify-center gap-x-4">
          <UpdateNotifier
            updateAvailable={updateAvailable}
            appState={appState}
          />
          <DiagnosticsDialog
            appState={appState}
            setPreviewEnabled={setPreviewEnabled}
          >
            <Button variant="ghost" size="icon">
              <FileText size={20} />
            </Button>
          </DiagnosticsDialog>
          <TestButton recorderStatus={recorderStatus} appState={appState} />
          <DiscordButton appState={appState} />
          <PatreonButton appState={appState} />
        </div>
        {!!appVersion && (
          <Tooltip content={versionTooltip}>
            <button
              type="button"
              onClick={handleCheckForUpdates}
              disabled={checkingForUpdate}
              className="w-full mt-1 text-foreground font-sans text-[11px] font-bold text-center opacity-75 hover:opacity-100 transition-opacity cursor-pointer disabled:cursor-wait flex items-center justify-center gap-1 bg-transparent border-0 p-0"
            >
              {checkingForUpdate && (
                <RefreshCw size={11} className="animate-spin shrink-0" />
              )}
              <span>
                {getLocalePhrase(language, Phrase.Version)} {appVersion}
              </span>
            </button>
          </Tooltip>
        )}
      </div>
    </div>
  );
};

export default SideMenu;
