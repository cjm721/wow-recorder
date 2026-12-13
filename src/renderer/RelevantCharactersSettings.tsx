import { Dispatch, SetStateAction, useState } from 'react';
import { ConfigurationSchema } from 'config/configSchema';
import { AppState, RendererVideo } from 'main/types';
import { getLocalePhrase } from 'localisation/translations';
import { Phrase } from 'localisation/phrases';
import { Info, Plus, Trash2, X } from 'lucide-react';
import { Button } from './components/Button/Button';
import { Input } from './components/Input/Input';
import Label from './components/Label/Label';
import { Tooltip } from './components/Tooltip/Tooltip';
import {
  buildRelevantCharacterKeySet,
  normalizeCharacterKey,
  parseCharacterNameRealm,
} from './rendererutils';
import { setConfigValue } from './useSettings';

interface IProps {
  appState: AppState;
  config: ConfigurationSchema;
  setConfig: Dispatch<SetStateAction<ConfigurationSchema>>;
  videoState: RendererVideo[];
}

const RelevantCharactersSettings = (props: IProps) => {
  const { appState, config, setConfig, videoState } = props;
  const { language } = appState;
  const [inputValue, setInputValue] = useState('');

  const configured = config.relevantCharacters || [];
  const configuredKeys = buildRelevantCharacterKeySet(configured);

  const updateList = (next: string[]) => {
    setConfigValue('relevantCharacters', next);
    setConfig((prev) => ({ ...prev, relevantCharacters: next }));
  };

  const addCharacterEntry = (rawEntry: string) => {
    const parsed = parseCharacterNameRealm(rawEntry);
    if (!parsed) return;

    const normalizedKey = normalizeCharacterKey(parsed.name, parsed.realm);
    if (configuredKeys.has(normalizedKey)) {
      setInputValue('');
      return;
    }

    const formatted = `${parsed.name}-${parsed.realm}`;
    updateList([...configured, formatted]);
    setInputValue('');
  };

  const removeCharacterEntry = (index: number) => {
    const next = [...configured];
    next.splice(index, 1);
    updateList(next);
  };

  const clearCharacters = () => {
    updateList([]);
  };

  const parsedInput = parseCharacterNameRealm(inputValue);
  const inputDuplicate = parsedInput
    ? configuredKeys.has(
        normalizeCharacterKey(parsedInput.name, parsedInput.realm),
      )
    : false;
  const canAdd = Boolean(parsedInput) && !inputDuplicate;

  // Suggest recent player characters from local/cloud recordings not yet added.
  const suggestionMap = new Map<string, string>();
  const orderedVideos = [
    ...videoState.filter((rv) => !rv.cloud),
    ...videoState.filter((rv) => rv.cloud),
  ];

  for (const rv of orderedVideos) {
    const name = rv.player?._name?.trim();
    const realm = rv.player?._realm?.trim();
    if (!name || !realm || name === 'WCR Multipov Name') continue;
    const key = normalizeCharacterKey(name, realm);
    if (configuredKeys.has(key) || suggestionMap.has(key)) continue;
    suggestionMap.set(key, `${name}-${realm}`);
    if (suggestionMap.size >= 8) break;
  }

  const suggestions = Array.from(suggestionMap.values());

  return (
    <div className="flex flex-col gap-y-4">
      <div className="flex flex-col gap-y-1">
        <Label className="flex items-center">
          {getLocalePhrase(language, Phrase.RelevantCharactersLabel)}
          <Tooltip
            content={getLocalePhrase(
              language,
              Phrase.RelevantCharactersDescription,
            )}
            side="top"
          >
            <Info size={18} className="inline-flex ml-2" />
          </Tooltip>
        </Label>
        <p className="text-xs text-foreground/75">
          {getLocalePhrase(language, Phrase.RelevantCharactersDescription)}
        </p>
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (canAdd) addCharacterEntry(inputValue);
        }}
        className="flex flex-row items-center gap-2 max-w-lg"
      >
        <Input
          value={inputValue}
          onChange={(e) => setInputValue(e.target.value)}
          placeholder={getLocalePhrase(
            language,
            Phrase.RelevantCharactersPlaceholder,
          )}
        />
        <Button type="submit" variant="secondary" disabled={!canAdd}>
          <Plus size={16} className="mr-1" />
          {getLocalePhrase(language, Phrase.RelevantCharactersAddButton)}
        </Button>
        {configured.length > 0 && (
          <Button
            type="button"
            variant="ghost"
            onClick={clearCharacters}
            title={getLocalePhrase(
              language,
              Phrase.RelevantCharactersClearButton,
            )}
          >
            <Trash2 size={16} />
          </Button>
        )}
      </form>

      {configured.length === 0 ? (
        <p className="text-xs text-foreground/60">
          {getLocalePhrase(language, Phrase.RelevantCharactersEmpty)}
        </p>
      ) : (
        <div className="flex flex-wrap gap-2 max-w-2xl">
          {configured.map((entry, idx) => (
            <div
              key={entry}
              className="inline-flex items-center gap-x-1.5 rounded-md border border-border bg-card px-2.5 py-1 text-xs font-semibold text-foreground"
            >
              <span>{entry}</span>
              <button
                type="button"
                onClick={() => removeCharacterEntry(idx)}
                className="text-foreground/60 hover:text-foreground cursor-pointer"
                aria-label={`Remove ${entry}`}
              >
                <X size={14} />
              </button>
            </div>
          ))}
        </div>
      )}

      {suggestions.length > 0 && (
        <div className="flex flex-col gap-y-1.5">
          <span className="text-xs text-foreground/70">
            {getLocalePhrase(
              language,
              Phrase.RelevantCharactersSuggestionsLabel,
            )}
          </span>
          <div className="flex flex-wrap gap-1.5 max-w-2xl">
            {suggestions.map((entry) => (
              <Button
                key={entry}
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-xs"
                onClick={() => addCharacterEntry(entry)}
              >
                <Plus size={12} className="mr-1" />
                {entry}
              </Button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};

export default RelevantCharactersSettings;
