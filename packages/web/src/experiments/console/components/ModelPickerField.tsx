import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { listProviderModels } from '../skills/providers';
import type { AgentCredentials, ProviderModelCatalog, SettingsScope } from '../skills';
import {
  catalogModelId,
  catalogModelOptions,
  modelDetailsHint,
  piDisconnectedBackendHint,
  usablePiBackends,
  type CatalogModel,
  type EffortOption,
} from '../lib/model-options';
import { useEntity, invalidate } from '../store/cache';
import { K } from '../store/keys';
import { INPUT_CLASS, SELECT_CLASS, SelectShell } from './SettingsFormPrimitives';

const MODEL_SUGGESTION_LIMIT = 30;
const DROPDOWN_CLASS =
  'absolute left-0 right-0 top-full z-20 mt-1 max-h-60 overflow-y-auto rounded-lg border border-border bg-surface-elevated shadow-[0_18px_44px_-18px_rgba(0,0,0,0.85)]';
const OPTION_CLASS =
  'flex w-full flex-col gap-0.5 px-3 py-2 text-left font-mono text-console-12 transition-colors';
const STATUS_CLASS = 'px-3 py-2 font-mono text-console-11 text-text-tertiary';

interface ModelPickerFieldProps {
  agentId: string;
  scope: SettingsScope;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
  ariaLabel?: string;
  className?: string;
  agents?: AgentCredentials[];
  renderEffort?: (modelLevels: CatalogModel['effortLevels']) => ReactNode;
}

/** Catalog data supplements an editable model ID, including when the runtime is offline. */
export function ModelPickerField({
  agentId,
  scope,
  value,
  onChange,
  disabled = false,
  placeholder,
  ariaLabel,
  className = '',
  agents,
  renderEffort,
}: ModelPickerFieldProps): ReactElement {
  const [open, setOpen] = useState(false);
  const [requested, setRequested] = useState(false);
  const [query, setQuery] = useState('');
  const [activeModelId, setActiveModelId] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();
  const canBrowse = !disabled && agentId !== '';
  const expanded = canBrowse && open;
  const cacheKey = K.providerModelCatalog(agentId, scope);
  const { data, error } = useEntity(
    canBrowse ? cacheKey : undefined,
    () => listProviderModels(agentId, scope),
    { load: requested }
  );

  const catalog = describeCatalog(data, error);
  const modelId = catalogModelId(agentId, value);
  const selected = catalog.models.find(model => model.id === modelId);
  const piAgents = scope === 'user' && agentId === 'pi' ? agents : undefined;
  const backends = usablePiBackends(piAgents);
  const matches = catalogModelOptions(
    agentId,
    catalog.models,
    query,
    MODEL_SUGGESTION_LIMIT,
    showAll ? null : backends
  );
  const activeIndex = matches.options.findIndex(model => model.id === activeModelId);
  const active = matches.options[activeIndex];
  const activeOptionId = expanded && active ? `${listId}-${activeIndex}` : undefined;
  const disconnectedHint = piDisconnectedBackendHint(modelId, piAgents);

  useEffect(() => {
    if (activeModelId !== null && activeIndex < 0) setActiveModelId(null);
  }, [activeModelId, activeIndex]);

  useEffect(() => {
    if (activeOptionId)
      document.getElementById(activeOptionId)?.scrollIntoView?.({ block: 'nearest' });
  }, [activeOptionId]);

  const close = (): void => {
    setOpen(false);
    setQuery('');
    setActiveModelId(null);
  };
  const browse = (): void => {
    setRequested(true);
    setOpen(true);
  };
  const pick = (model: CatalogModel): void => {
    onChange(model.id);
    inputRef.current?.focus();
    close();
  };

  const navigate = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (!canBrowse) return;
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        event.preventDefault();
        browse();
        const down = event.key === 'ArrowDown';
        const count = matches.options.length;
        const nextIndex = down
          ? Math.min(count - 1, activeIndex + 1)
          : activeIndex < 0
            ? count - 1
            : Math.max(0, activeIndex - 1);
        setActiveModelId(matches.options[nextIndex]?.id ?? null);
        break;
      }
      case 'Enter':
        if (!expanded || !active) return;
        event.preventDefault();
        pick(active);
        break;
    }
  };

  return (
    <>
      <span
        className={`relative inline-flex flex-col gap-1 ${className}`}
        onKeyDown={event => {
          if (!expanded || event.key !== 'Escape') return;
          event.preventDefault();
          event.stopPropagation();
          // Focusing the input opens it, so close after focus has returned from a popup action.
          inputRef.current?.focus();
          close();
        }}
        onBlur={event => {
          if (!event.currentTarget.contains(event.relatedTarget)) close();
        }}
      >
        <input
          ref={inputRef}
          value={value}
          onChange={event => {
            onChange(event.target.value);
            setQuery(event.target.value);
            setActiveModelId(null);
            browse();
          }}
          onFocus={browse}
          onClick={browse}
          onKeyDown={navigate}
          disabled={disabled}
          placeholder={placeholder}
          aria-label={ariaLabel}
          autoComplete="off"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={expanded}
          aria-controls={expanded ? listId : undefined}
          aria-activedescendant={activeOptionId}
          className={`${INPUT_CLASS} ${disabled ? 'opacity-50' : ''}`}
        />

        {expanded ? (
          <ModelCatalogPopup
            listId={listId}
            catalog={catalog}
            matches={matches}
            activeIndex={activeIndex}
            onPick={pick}
            showAll={showAll}
            canFilterBackends={backends !== null}
            toggleBackends={() => setShowAll(visible => !visible)}
            onRefresh={() => {
              inputRef.current?.focus();
              setActiveModelId(null);
              invalidate(cacheKey, { discardData: true });
            }}
          />
        ) : null}

        {selected?.details ? (
          <p className={STATUS_CLASS}>{modelDetailsHint(selected.details)}</p>
        ) : null}
        {disconnectedHint ? (
          <p className="font-mono text-console-11 text-warning">{disconnectedHint}</p>
        ) : null}
      </span>
      {renderEffort?.(selected?.effortLevels)}
    </>
  );
}

interface CatalogView {
  models: CatalogModel[];
  status: string;
  action?: string;
}

function describeCatalog(
  result: ProviderModelCatalog | undefined,
  error: Error | undefined
): CatalogView {
  if (result?.status === 'ready') {
    return {
      models: result.models,
      status: readyCatalogMessage(result),
      action: 'Refresh models',
    };
  }

  if (result === undefined && error === undefined) {
    return { models: [], status: 'Loading models…' };
  }

  return {
    models: [],
    status: unavailableCatalogMessage(result),
    action: result?.status === 'unsupported' ? undefined : 'Retry',
  };
}

function readyCatalogMessage(result: Extract<ProviderModelCatalog, { status: 'ready' }>): string {
  const source =
    result.source === 'catalog'
      ? 'Provider catalog'
      : result.credentialScope === 'user'
        ? 'Your connection'
        : 'Install connection';
  if (result.models.length === 0) return `${source} returned no models. You can enter a model ID.`;
  return result.source === 'catalog' ? `${source} · model access may vary` : source;
}

function unavailableCatalogMessage(
  result: Exclude<ProviderModelCatalog, { status: 'ready' }> | undefined
): string {
  switch (result?.status) {
    case 'not_connected':
      return 'No credential connected. Connect this provider in Settings → Agents or enter a model ID.';
    case 'unsupported':
      return 'This provider does not list models. Enter a model ID.';
    case 'unavailable':
      if (result.reason === 'timeout')
        return 'Loading models timed out. You can retry or enter a model ID.';
      return 'Model lookup failed. Check the provider connection and retry, or enter a model ID.';
    default:
      return 'Could not load models. You can retry or enter a model ID.';
  }
}

function ModelCatalogPopup({
  listId,
  catalog,
  matches,
  activeIndex,
  onPick,
  showAll,
  canFilterBackends,
  toggleBackends,
  onRefresh,
}: {
  listId: string;
  catalog: CatalogView;
  matches: ReturnType<typeof catalogModelOptions>;
  activeIndex: number;
  onPick: (model: CatalogModel) => void;
  showAll: boolean;
  canFilterBackends: boolean;
  toggleBackends: () => void;
  onRefresh: () => void;
}): ReactElement {
  const { options, more, hiddenByFilter } = matches;
  const noMatches = catalog.models.length > 0 && options.length === 0 && hiddenByFilter === 0;
  return (
    <div className={DROPDOWN_CLASS}>
      <p className={STATUS_CLASS} role="status">
        {catalog.status}
      </p>
      <ul id={listId} role="listbox" aria-label="Models" className="list-none">
        {options.map((model, index) => (
          <ModelCatalogOption
            key={model.id}
            id={`${listId}-${index}`}
            model={model}
            active={index === activeIndex}
            onPick={onPick}
          />
        ))}
      </ul>
      {noMatches ? (
        <p className={STATUS_CLASS}>No matching models. You can enter a model ID.</p>
      ) : null}
      {more > 0 ? <p className={STATUS_CLASS}>{more} more. Keep typing to narrow.</p> : null}
      {canFilterBackends && (hiddenByFilter > 0 || showAll) ? (
        <button
          type="button"
          onClick={toggleBackends}
          className={`${STATUS_CLASS} hover:text-text-primary`}
        >
          {showAll ? 'Show connected backends only' : 'Show all backends'}
        </button>
      ) : null}
      {catalog.action ? (
        <button
          type="button"
          onClick={onRefresh}
          className={`${STATUS_CLASS} hover:text-text-primary`}
        >
          {catalog.action}
        </button>
      ) : null}
    </div>
  );
}

function ModelCatalogOption({
  id,
  model,
  active,
  onPick,
}: {
  id: string;
  model: CatalogModel;
  active: boolean;
  onPick: (model: CatalogModel) => void;
}): ReactElement {
  return (
    <li role="presentation">
      <button
        id={id}
        type="button"
        role="option"
        tabIndex={-1}
        aria-selected={active}
        onMouseDown={event => event.preventDefault()}
        onClick={() => onPick(model)}
        className={`${OPTION_CLASS} ${active ? 'bg-surface-hover' : 'hover:bg-surface-hover'}`}
      >
        <span className="truncate text-text-primary">{model.label ?? model.id}</span>
        {model.label && model.label !== model.id ? (
          <span className="truncate text-console-10 text-text-tertiary">{model.id}</span>
        ) : null}
        {model.details ? (
          <span className="truncate text-console-10 text-text-tertiary">
            {modelDetailsHint(model.details)}
          </span>
        ) : null}
      </button>
    </li>
  );
}

export function ModelEffortSelect({
  options,
  value,
  onChange,
  ariaLabel,
  placeholder = 'effort',
  className,
  selectClassName = SELECT_CLASS,
}: {
  options: readonly EffortOption[];
  value: string;
  onChange: (value: EffortOption | '') => void;
  ariaLabel: string;
  placeholder?: string;
  className?: string;
  selectClassName?: string;
}): ReactElement {
  return (
    <SelectShell className={className}>
      <select
        value={value}
        onChange={event => onChange(options.find(level => level === event.target.value) ?? '')}
        aria-label={ariaLabel}
        className={selectClassName}
      >
        <option value="">{placeholder}</option>
        {value !== '' && !options.some(level => level === value) ? (
          <option value={value} disabled>
            {value} (not offered)
          </option>
        ) : null}
        {options.map(level => (
          <option key={level} value={level}>
            {level}
          </option>
        ))}
      </select>
    </SelectShell>
  );
}
