import * as React from 'react';
import { configSchema } from 'config/configSchema';
import { AppState, RecStatus } from 'main/types';
import { useEffect, useRef, useState } from 'react';
import { FolderOpen, HardDrive, Info, Play, Trash2 } from 'lucide-react';
import { getLocalePhrase } from 'localisation/translations';
import { setConfigValues, useSettings } from './useSettings';
import { pathSelect } from './rendererutils';
import { Button } from './components/Button/Button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from './components/Dialog/Dialog';
import { Input } from './components/Input/Input';
import Label from './components/Label/Label';
import Switch from './components/Switch/Switch';
import { Tooltip } from './components/Tooltip/Tooltip';
import Progress from './components/Progress/Progress';
import TextBanner from './components/TextBanner/TextBanner';
import { useToast } from './components/Toast/useToast';
import { Phrase } from 'localisation/phrases';

interface IProps {
  recorderStatus: RecStatus;
  appState: AppState;
}

const ipc = window.electron.ipcRenderer;
let debounceTimeout: NodeJS.Timeout | null;

const GeneralSettings: React.FC<IProps> = (props: IProps) => {
  const { recorderStatus, appState } = props;
  const { language } = appState;
  const [config, setConfig] = useSettings();
  const { toast } = useToast();
  const [deletingUploaded, setDeletingUploaded] = useState(false);
  const [runningStorageScan, setRunningStorageScan] = useState(false);

  const initialRender = useRef(true);

  // Local string state so the user can freely edit the field (e.g. clear it
  // to retype), only committed to the config on blur.
  const [innerMaxStorage, setInnerMaxStorage] = useState<string>(
    String(config.maxStorage),
  );

  useEffect(() => {
    if (initialRender.current) {
      // Drop out if initial render, we don't care about settings
      // changes until the user has had a chance to make some.
      initialRender.current = false;
      return;
    }

    setConfigValues({
      storagePath: config.storagePath,
      bufferStoragePath: config.bufferStoragePath,
      separateBufferPath: config.separateBufferPath,
      maxStorage: config.maxStorage,
      storageLimit: config.storageLimit,
      storageLimitUploadedOnly: config.storageLimitUploadedOnly,
    });

    if (debounceTimeout) {
      clearTimeout(debounceTimeout);
    }

    debounceTimeout = setTimeout(() => {
      ipc.reconfigureBase();
    }, 500);
  }, [
    config.separateBufferPath,
    config.storagePath,
    config.bufferStoragePath,
    config.maxStorage,
    config.storageLimit,
    config.storageLimitUploadedOnly,
  ]);

  const setSeparateBufferPath = (checked: boolean) => {
    setConfig((prevState) => {
      return {
        ...prevState,
        bufferStoragePath: '',
        separateBufferPath: checked,
      };
    });
  };

  const isComponentDisabled = () => {
    const isRecording = recorderStatus === RecStatus.Recording;
    const isOverrunning = recorderStatus === RecStatus.Overrunning;
    return isRecording || isOverrunning;
  };

  const getDisabledText = () => {
    if (!isComponentDisabled()) {
      return <></>;
    }

    return (
      <TextBanner>
        {getLocalePhrase(language, Phrase.SettingsDisabledText)}
      </TextBanner>
    );
  };

  const setStoragePath = async () => {
    const newPath = await pathSelect(config.storagePath);

    if (newPath === '') {
      return;
    }

    setConfig((prevState) => {
      return {
        ...prevState,
        storagePath: newPath,
      };
    });
  };

  const getStoragePathField = () => {
    if (isComponentDisabled()) {
      return <></>;
    }

    return (
      <div className="flex flex-col w-[700px]">
        <Label htmlFor="storagePath" className="flex items-center">
          {getLocalePhrase(language, Phrase.DiskStorageFolderLabel)}
          <Tooltip
            content={getLocalePhrase(
              language,
              configSchema.storagePath.description,
            )}
            side="top"
          >
            <Info size={20} className="inline-flex ml-2" />
          </Tooltip>
        </Label>
        <div className="flex">
          <Input
            name="storagePath"
            value={config.storagePath}
            onClick={setStoragePath}
            required
            disabled={isComponentDisabled()}
            readOnly
          />
          <Tooltip
            content={getLocalePhrase(language, Phrase.OpenFolderButtonTooltip)}
            side="top"
          >
            <Button
              variant="ghost"
              disabled={!config.storagePath}
              onClick={() => ipc.openSystemExplorer(config.storagePath)}
            >
              <FolderOpen size={20} />
            </Button>
          </Tooltip>
        </div>
        {config.storagePath === '' && (
          <span className="text-error text-sm">
            {getLocalePhrase(language, Phrase.MustNotBeEmpty)}
          </span>
        )}
      </div>
    );
  };

  const setBufferPath = async () => {
    if (isComponentDisabled()) {
      return;
    }

    const newPath = await pathSelect(config.bufferStoragePath);

    if (newPath === '') {
      return;
    }

    setConfig((prevState) => {
      return {
        ...prevState,
        bufferStoragePath: newPath,
      };
    });
  };

  const getBufferSwitch = () => {
    if (isComponentDisabled()) {
      return <></>;
    }

    return (
      <div className="flex flex-col">
        <Label htmlFor="separateBufferPath" className="flex items-center">
          {getLocalePhrase(language, Phrase.SeparateBufferFolderLabel)}
          <Tooltip
            content={getLocalePhrase(
              language,
              configSchema.separateBufferPath.description,
            )}
            side="top"
          >
            <Info size={20} className="inline-flex ml-2" />
          </Tooltip>
        </Label>
        <div className="flex h-10 items-center">
          <Switch
            checked={Boolean(config.separateBufferPath)}
            name="separateBufferPath"
            onCheckedChange={setSeparateBufferPath}
          />
        </div>
      </div>
    );
  };

  const getBufferPathField = () => {
    if (isComponentDisabled()) {
      return <></>;
    }

    if (!config.separateBufferPath) {
      return <></>;
    }

    return (
      <div className="flex flex-col w-1/3 min-w-60 max-w-80">
        <Label htmlFor="bufferStoragePath" className="flex items-center">
          {getLocalePhrase(language, Phrase.BufferFolderLabel)}
          <Tooltip
            content={getLocalePhrase(
              language,
              configSchema.bufferStoragePath.description,
            )}
            side="top"
          >
            <Info size={20} className="inline-flex ml-2" />
          </Tooltip>
        </Label>
        <Input
          name="bufferStoragePath"
          value={config.bufferStoragePath}
          onClick={setBufferPath}
          required
          disabled={isComponentDisabled()}
          readOnly
        />
      </div>
    );
  };

  const parseMaxStorage = (value: string) => {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  };

  const setMaxStorage = (event: React.ChangeEvent<HTMLInputElement>) => {
    setInnerMaxStorage(event.target.value);
  };

  const onBlurMaxStorage = () => {
    const maxStorage = parseMaxStorage(innerMaxStorage);

    if (maxStorage === null) {
      // Invalid input, revert to the last committed value.
      setInnerMaxStorage(String(config.maxStorage));
      return;
    }

    setConfig((prevState) => {
      return { ...prevState, maxStorage };
    });
  };

  const onKeyDownMaxStorage = (
    event: React.KeyboardEvent<HTMLInputElement>,
  ) => {
    if (event.key === 'Enter') {
      event.currentTarget.blur();
    }
  };

  const getMaxStorageField = () => {
    if (isComponentDisabled()) {
      return <></>;
    }

    return (
      <div className="flex flex-col w-40">
        <Label htmlFor="maxDiskStorage" className="flex items-center">
          {getLocalePhrase(language, Phrase.MaxDiskStorageLabel)}
          <Tooltip
            content={getLocalePhrase(
              language,
              configSchema.maxStorage.description,
            )}
            side="top"
          >
            <Info size={20} className="inline-flex ml-2" />
          </Tooltip>
        </Label>
        <Input
          name="maxDiskStorage"
          value={innerMaxStorage}
          onChange={setMaxStorage}
          onBlur={onBlurMaxStorage}
          onKeyDown={onKeyDownMaxStorage}
          inputMode="numeric"
          required
          disabled={isComponentDisabled()}
        />
      </div>
    );
  };

  const getDiskUsageBar = () => {
    const usage = Math.round(appState.diskStatus.usage / 1024 ** 3);
    const max = Math.round(appState.diskStatus.limit / 1024 ** 3);
    let perc = max === 0 ? 100 : (100 * usage) / max;
    if (perc > 100) perc = 100;
    const text = max === 0 ? `${usage}GB / ∞` : `${usage}GB / ${max}GB`;

    return (
      <div className="flex-col">
        <Label className="flex items-center">
          {getLocalePhrase(language, Phrase.DiskUsageDescription)}
        </Label>

        <div className="flex flex-row items-center justify-start w-80 gap-x-2 py-2">
          <HardDrive size={24} className="text-foreground-lighter" />
          <Progress value={perc} className="h-3" />
          <span className="text-[11px] text-foreground font-semibold whitespace-nowrap">
            {text}
          </span>
        </div>
      </div>
    );
  };

  const setStorageLimit = (checked: boolean) => {
    setConfig((prevState) => {
      return {
        ...prevState,
        storageLimit: checked,
      };
    });
  };

  const setStorageLimitUploadedOnly = (checked: boolean) => {
    setConfig((prevState) => {
      return {
        ...prevState,
        storageLimitUploadedOnly: checked,
      };
    });
  };

  const handleDeleteAllUploaded = async () => {
    setDeletingUploaded(true);

    try {
      const result = await ipc.deleteAllUploadedDiskVideos();

      if (!result.ok) {
        toast({
          variant: 'destructive',
          title: getLocalePhrase(language, Phrase.DeleteAllUploadedDoneTitle),
          description: getLocalePhrase(
            language,
            Phrase.DeleteAllUploadedUnavailableText,
          ),
        });
        return;
      }

      if (result.deletedCount === 0) {
        toast({
          title: getLocalePhrase(language, Phrase.DeleteAllUploadedDoneTitle),
          description: getLocalePhrase(
            language,
            Phrase.DeleteAllUploadedNoneText,
          ),
        });
        return;
      }

      const freedGb = (result.freedBytes / 1024 ** 3).toFixed(2);
      toast({
        title: getLocalePhrase(language, Phrase.DeleteAllUploadedDoneTitle),
        description: `${result.deletedCount} local video(s) deleted (${freedGb} GB freed).`,
      });
    } catch (error) {
      toast({
        variant: 'destructive',
        title: getLocalePhrase(language, Phrase.DeleteAllUploadedDoneTitle),
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setDeletingUploaded(false);
    }
  };

  const handleRunStorageScan = async () => {
    setRunningStorageScan(true);

    try {
      const result = await ipc.runDiskStorageScan();
      const title = getLocalePhrase(language, Phrase.RunStorageScanDoneTitle);

      if (!result.ok) {
        const description =
          result.reason === 'no-limit'
            ? getLocalePhrase(language, Phrase.RunStorageScanNoLimitText)
            : getLocalePhrase(
                language,
                Phrase.DeleteAllUploadedUnavailableText,
              );
        toast({
          variant: 'destructive',
          title,
          description,
        });
        return;
      }

      if (result.reason === 'under-limit') {
        toast({
          title,
          description: getLocalePhrase(
            language,
            Phrase.RunStorageScanUnderLimitText,
          ),
        });
        return;
      }

      if (result.deletedCount === 0) {
        toast({
          title,
          description: getLocalePhrase(
            language,
            Phrase.RunStorageScanNoMatchText,
          ),
        });
        return;
      }

      const freedGb = (result.freedBytes / 1024 ** 3).toFixed(2);
      toast({
        title,
        description: `${result.deletedCount} local video(s) deleted (${freedGb} GB freed).`,
      });
    } catch (error) {
      toast({
        variant: 'destructive',
        title: getLocalePhrase(language, Phrase.RunStorageScanDoneTitle),
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setRunningStorageScan(false);
    }
  };

  const renderConfirmActionButton = (options: {
    tooltip: string;
    buttonText: string;
    confirmText: string;
    dialogBody: React.ReactNode;
    icon: React.ReactNode;
    disabled: boolean;
    busy: boolean;
    variant: 'destructive' | 'outline';
    onConfirm: () => void;
  }) => (
    <Tooltip content={options.tooltip} side="top">
      <div>
        <Dialog>
          <DialogTrigger asChild>
            <Button
              variant={options.variant}
              size="sm"
              disabled={options.disabled}
            >
              {options.icon}
              {options.buttonText}
            </Button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>
                {getLocalePhrase(language, Phrase.AreYouSure)}
              </DialogTitle>
            </DialogHeader>
            <div className="text-sm flex flex-col gap-y-2">
              {options.dialogBody}
            </div>
            <DialogFooter>
              <DialogClose asChild>
                <Button variant="ghost">
                  {getLocalePhrase(language, Phrase.CancelTooltip)}
                </Button>
              </DialogClose>
              <DialogClose asChild>
                <Button
                  variant="destructive"
                  onClick={options.onConfirm}
                  disabled={options.busy}
                >
                  {options.confirmText}
                </Button>
              </DialogClose>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    </Tooltip>
  );

  const getStorageLimitUploadedOnlySwitch = () => {
    if (isComponentDisabled()) {
      return <></>;
    }

    const canDeleteUploaded =
      appState.cloudStatus.enabled && appState.cloudStatus.authenticated;

    return (
      <div className="flex flex-col">
        <Label htmlFor="storageLimitUploadedOnly" className="flex items-center">
          {getLocalePhrase(language, Phrase.StorageLimitUploadedOnlyLabel)}
          <Tooltip
            content={getLocalePhrase(
              language,
              configSchema.storageLimitUploadedOnly.description,
            )}
            side="top"
          >
            <Info size={20} className="inline-flex ml-2" />
          </Tooltip>
        </Label>
        <div className="flex h-10 items-center gap-x-3">
          <Switch
            checked={Boolean(config.storageLimitUploadedOnly)}
            id="storageLimitUploadedOnly"
            name="storageLimitUploadedOnly"
            onCheckedChange={setStorageLimitUploadedOnly}
          />
          {renderConfirmActionButton({
            tooltip: getLocalePhrase(language, Phrase.DeleteAllUploadedTooltip),
            buttonText: getLocalePhrase(
              language,
              Phrase.DeleteAllUploadedButton,
            ),
            confirmText: getLocalePhrase(
              language,
              Phrase.DeleteAllUploadedConfirmButton,
            ),
            dialogBody: getLocalePhrase(
              language,
              Phrase.DeleteAllUploadedDialogText,
            ),
            icon: <Trash2 size={14} className="mr-1.5" />,
            disabled: deletingUploaded || !canDeleteUploaded,
            busy: deletingUploaded,
            variant: 'destructive',
            onConfirm: handleDeleteAllUploaded,
          })}
        </div>
      </div>
    );
  };

  const getStorageLimitSwitch = () => {
    if (isComponentDisabled()) {
      return <></>;
    }

    const canDeleteUploaded =
      appState.cloudStatus.enabled && appState.cloudStatus.authenticated;
    const canRunStorageScan =
      !config.storageLimitUploadedOnly || canDeleteUploaded;

    return (
      <div className="flex flex-col">
        <Label htmlFor="storageLimit" className="flex items-center">
          {getLocalePhrase(language, Phrase.StorageLimitLabel)}
          <Tooltip
            content={getLocalePhrase(
              language,
              configSchema.storageLimit.description,
            )}
            side="top"
          >
            <Info size={20} className="inline-flex ml-2" />
          </Tooltip>
        </Label>
        <div className="flex h-10 items-center gap-x-3">
          <Switch
            checked={Boolean(config.storageLimit)}
            id="storageLimit"
            name="storageLimit"
            onCheckedChange={setStorageLimit}
          />
          {renderConfirmActionButton({
            tooltip: getLocalePhrase(language, Phrase.RunStorageScanTooltip),
            buttonText: getLocalePhrase(language, Phrase.RunStorageScanButton),
            confirmText: getLocalePhrase(
              language,
              Phrase.RunStorageScanConfirmButton,
            ),
            dialogBody: (
              <>
                <p>
                  {getLocalePhrase(language, Phrase.RunStorageScanDialogText)}
                </p>
                <p className="text-muted-foreground">
                  {config.storageLimitUploadedOnly
                    ? getLocalePhrase(
                        language,
                        Phrase.RunStorageScanUploadedOnlyNote,
                      )
                    : getLocalePhrase(language, Phrase.RunStorageScanAllNote)}
                </p>
              </>
            ),
            icon: <Play size={14} className="mr-1.5" />,
            disabled: runningStorageScan || !canRunStorageScan,
            busy: runningStorageScan,
            variant: 'outline',
            onConfirm: handleRunStorageScan,
          })}
        </div>
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-y-6">
      {getDisabledText()}
      {getStoragePathField()}

      <div className="flex flex-row flex-wrap items-center gap-x-10 gap-y-4">
        {getStorageLimitSwitch()}
        {getMaxStorageField()}
        {getStorageLimitUploadedOnlySwitch()}
        {getDiskUsageBar()}
      </div>

      <div className="flex flex-row flex-wrap items-center gap-x-10 gap-y-4">
        {getBufferSwitch()}
        {getBufferPathField()}
      </div>
    </div>
  );
};

export default GeneralSettings;
