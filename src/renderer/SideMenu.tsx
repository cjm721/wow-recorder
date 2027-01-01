import {
  Clapperboard,
  Cog,
  Dice2,
  Dice3,
  Dice5,
  FileText,
  FlaskConical,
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
  InstantReplayState,
  ManualUpdateCheckResult,
  MicStatus,
  Pages,
  RecStatus,
  SaveStatus,
  SettingsTab,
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
import DiscordButton from './DiscordButton';
import ApplicationStatusCard from './containers/ApplicationStatusCard/ApplicationStatusCard';
import { ScrollArea } from './components/ScrollArea/ScrollArea';
import UpdateNotifier from './containers/UpdateNotifier/UpdateNotifier';
import CloudStatusCard from './containers/ApplicationStatusCard/CloudStatusCard';
import { Phrase } from 'localisation/phrases';
import PatreonButton from './PatreonButton';
import { Badge } from './components/Badge/Badge';
import { Button } from './components/Button/Button';
import Switch from './components/Switch/Switch';
import { Tooltip } from './components/Tooltip/Tooltip';
import DiagnosticsDialog from './DiagnosticsDialog';
import { Input } from './components/Input/Input';
import TestDialog from './TestDialog';
import { cn } from './components/utils';
import { useToast } from './components/Toast/useToast';

const ipc = window.electron.ipcRenderer;

interface IProps {
  recorderStatus: RecStatus;
  replayBufferSeconds: number;
  replayBufferSizeMb: number;
  videoCounters: Record<VideoCategory, number>;
  appState: AppState;
  setAppState: React.Dispatch<React.SetStateAction<AppState>>;
  persistentProgressRef: RefObject<number>;
  error: string;
  micStatus: MicStatus;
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
    replayBufferSizeMb,
    recorderCategory,
    videoCounters,
    appState,
    setAppState,
    persistentProgressRef,
    error,
    micStatus,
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
    const online = Boolean(instantReplayState.current);
    const disabled = !online && appState.page !== Pages.InstantReplay;

    return (
      <Menu.Item
        value={Pages.InstantReplay}
        className="py-[4px]"
        disabled={disabled}
      >
        <Menu.Item.Icon>
          <Radio />
        </Menu.Item.Icon>
        {/* Don't wrap, so the menu doesn't move when the badge changes. */}
        <span className="min-w-0 truncate">
          {getLocalePhrase(language, Phrase.InstantReplayLabel)}
        </span>
        {online ? (
          <Badge variant="default" className="ml-auto shrink-0 px-2">
            {getLocalePhrase(language, Phrase.InstantReplayOnline)}
          </Badge>
        ) : (
          <Tooltip
            content={getLocalePhrase(language, Phrase.InstantReplayDisabled)}
          >
            <span className="ml-auto inline-flex shrink-0">
              <Badge variant="secondary" className="px-2">
                {getLocalePhrase(language, Phrase.InstantReplayOffline)}
              </Badge>
            </span>
          </Tooltip>
        )}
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
        // Start on the first tab, unless we're already on the page.
        settingsTab:
          prevState.page === newPage
            ? prevState.settingsTab
            : SettingsTab.APPLICATION,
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

  // Only one status card can be expanded at a time.
  const [openCard, setOpenCard] = useState<'recorder' | 'cloud' | null>(null);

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
    <ScrollArea
      // Radix wraps the content in a table, which grows to fit long text and
      // can't fill the height, so make it a flexbox instead.
      // The scrollbar is inset to line up with the top of the first card.
      className={cn(
        'h-full w-[284px] shrink-0 bg-background',
        '[&>[data-radix-scroll-area-viewport]>div]:!flex [&>[data-radix-scroll-area-viewport]>div]:min-h-full',
        '[&>[data-orientation=vertical]]:mr-0.5 [&>[data-orientation=vertical]]:pb-1 [&>[data-orientation=vertical]]:pt-4',
      )}
      withScrollIndicators={false}
    >
      <div className="flex w-full min-w-0 flex-col px-4 pb-2 pt-4">
        {/* The cards sit slightly closer to the edges than the menu. */}
        <div className="-mx-1">
          <ApplicationStatusCard
            recorderStatus={recorderStatus}
            activityStatus={activityStatus}
            error={error}
            micStatus={micStatus}
            savingStatus={savingStatus}
            config={config}
            appState={appState}
            combatLoggingStatus={combatLoggingStatus}
            replayBufferSeconds={replayBufferSeconds}
            replayBufferSizeMb={replayBufferSizeMb}
            open={openCard === 'recorder'}
            setOpen={(open) => setOpenCard(open ? 'recorder' : null)}
          />
          <CloudStatusCard
            appState={appState}
            config={config}
            open={openCard === 'cloud'}
            setOpen={(open) => setOpenCard(open ? 'cloud' : null)}
          />
        </div>

        {/* The menu can be scrolled underneath the title bar, and its drag
            region would otherwise swallow the clicks. */}
        <div className="flex flex-1 flex-col [-webkit-app-region:no-drag]">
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
            {/* A page rather than a category, so needs its own menu. */}
            <Menu
              initialValue={
                appState.page === Pages.InstantReplay ? appState.page : false
              }
              onChange={handleChangePage}
            >
              {renderInstantReplayTab()}
            </Menu>
          </Menu>
          <Separator className="my-5" />
          <div className="flex flex-col w-full gap-y-2">
            <Menu.Label>
              {getLocalePhrase(language, Phrase.TogglesHeading)}
            </Menu.Label>
            <Tooltip
              content={getLocalePhrase(language, Phrase.LocalPlusTooltip)}
            >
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
                    appState.daysOldFilter !== null &&
                    appState.daysOldFilter > 0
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
          <div className="mt-auto pt-5">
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
              <TestDialog
                recorderStatus={recorderStatus}
                config={config}
                appState={appState}
                setPreviewEnabled={setPreviewEnabled}
              >
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={getLocalePhrase(language, Phrase.TestDialogTitle)}
                >
                  <FlaskConical size={20} />
                </Button>
              </TestDialog>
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
      </div>
    </ScrollArea>
  );
};

export default SideMenu;
