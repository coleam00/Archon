import { useState, type ReactElement } from 'react';
import type { AgentCredentials, ProviderModelCatalog } from '../skills';
import {
  curatedOptionsForAgent,
  filterModelOptions,
  findPiModel,
  modelPickerShape,
  piDisconnectedBackendHint,
  piModelHint,
  piModelOptions,
  usablePiBackends,
  type ModelOption,
  type PiPickerResult,
} from '../lib/model-options';
import { INPUT_CLASS } from './SettingsFormPrimitives';

/** Cap on rendered Pi suggestions: a connection can offer hundreds of models. */
const PI_SUGGESTION_LIMIT = 30;

const DROPDOWN_CLASS =
  // Same elevation recipe as ProjectRow's context menu (the console's other
  // floating dropdown).
  'absolute left-0 right-0 top-full z-20 mt-1 max-h-60 overflow-y-auto rounded-lg border border-border bg-surface-elevated shadow-[0_18px_44px_-18px_rgba(0,0,0,0.85)]';
const OPTION_CLASS =
  // Stacked two-line row (same shape as ArtifactPanel's list rows): the model
  // name is the primary identifier and keeps the full row width; the
  // reasoning hint rides a muted second line so it can never crowd the
  // name out (#2031).
  'flex w-full flex-col gap-0.5 px-3 py-2 text-left font-mono text-console-12 transition-colors hover:bg-surface-hover';
const FOOTER_BUTTON_CLASS =
  'w-full border-t border-border px-3 py-2 text-left font-mono text-console-11 text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary';

interface ModelPickerFieldProps {
  /** Agent provider id ('' renders plain free text — e.g. an unset tier row). */
  agentId: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
  ariaLabel?: string;
  /** Sizing classes for the field wrapper (e.g. 'min-w-40 flex-1'). */
  className?: string;
  /** Agents matrix (K.providerConnections) — undefined means no readiness data (401 or error). */
  agents?: AgentCredentials[];
  /**
   * Pi's model listing for the scope this field edits (K.providerModels). Undefined while
   * it loads or when the request failed; only a `models` answer gives suggestions.
   */
  piCatalog?: ProviderModelCatalog;
}

/**
 * Agent-aware model input (#1957). One component, two shapes:
 * - Pi: searchable picker over the models the scope's connection offers,
 *   default-filtered to usable backends per the agents matrix, with an explicit
 *   "show all backends" toggle. Reasoning-level hints ride each suggestion and
 *   the exact match. Models the listing does not report are free-typed.
 * - Claude/Codex (and unknown agents): free text; Claude/Codex surface their
 *   curated common options as suggestions.
 *
 * Pickers guide, never gate: every shape saves arbitrary strings, and a model
 * on a disconnected backend only draws a non-blocking inline hint.
 */
export function ModelPickerField(props: ModelPickerFieldProps): ReactElement {
  return <ModelCombobox {...props} />;
}

/** Suggestion row; `onMouseDown` is prevented by the list container so the input never blurs. */
function OptionRow({
  option,
  onPick,
}: {
  option: ModelOption;
  onPick: (o: ModelOption) => void;
}): ReactElement {
  return (
    <button
      type="button"
      onClick={() => {
        onPick(option);
      }}
      className={OPTION_CLASS}
    >
      <span className="truncate text-text-primary">{option.value}</span>
      {option.hint !== undefined ? (
        <span className="truncate text-console-10 text-text-tertiary">{option.hint}</span>
      ) : null}
    </button>
  );
}

function ModelCombobox({
  agentId,
  value,
  onChange,
  disabled = false,
  placeholder,
  ariaLabel,
  className = '',
  agents,
  piCatalog,
}: ModelPickerFieldProps): ReactElement {
  const [open, setOpen] = useState(false);
  // Pi only: include backends without a usable credential in the suggestions.
  const [showAll, setShowAll] = useState(false);
  const shape = modelPickerShape(agentId);

  // Suggestions per shape; the field's text doubles as the search query.
  const backends = shape === 'pi' ? usablePiBackends(agents) : null;
  const piModels = piCatalog?.state === 'models' ? piCatalog.models : undefined;
  const pi =
    shape === 'pi' ? piModelOptions(piModels, value, backends, showAll, PI_SUGGESTION_LIMIT) : null;
  const options =
    pi !== null ? pi.options : filterModelOptions(curatedOptionsForAgent(agentId), value);

  const pick = (o: ModelOption): void => {
    onChange(o.value);
    setOpen(false);
  };

  // Under-field hints (outside the dropdown, so they show while typing too).
  const exactPi = shape === 'pi' ? findPiModel(piModels, value) : undefined;
  const exactPiHint = exactPi !== undefined ? piModelHint(exactPi) : undefined;
  const disconnectedHint =
    shape === 'pi' && !disabled ? piDisconnectedBackendHint(value, agents) : null;

  const hasDropdownContent = options.length > 0 || shape === 'pi';

  return (
    <span className={`relative inline-flex flex-col gap-1 ${className}`}>
      <input
        value={value}
        onChange={e => {
          onChange(e.target.value);
          setOpen(true);
        }}
        onFocus={() => {
          setOpen(true);
        }}
        onBlur={() => {
          setOpen(false);
        }}
        onKeyDown={e => {
          if (e.key === 'Escape') setOpen(false);
        }}
        disabled={disabled}
        placeholder={placeholder}
        aria-label={ariaLabel}
        autoComplete="off"
        className={`${INPUT_CLASS} ${disabled ? 'opacity-50' : ''}`}
      />

      {open && !disabled && hasDropdownContent ? (
        // preventDefault keeps focus in the input, so option clicks land
        // before any blur-close — the standard combobox trick.
        <div
          className={DROPDOWN_CLASS}
          onMouseDown={e => {
            e.preventDefault();
          }}
        >
          {options.map(o => (
            <OptionRow key={o.value} option={o} onPick={pick} />
          ))}

          {pi !== null ? (
            <PiDropdownFooter
              pi={pi}
              optionCount={options.length}
              catalog={piCatalog}
              filterable={backends !== null}
              showAll={showAll}
              onToggleShowAll={() => {
                setShowAll(s => !s);
              }}
            />
          ) : null}
        </div>
      ) : null}

      {exactPiHint !== undefined ? (
        <p className="font-mono text-console-11 text-text-tertiary">{exactPiHint}</p>
      ) : null}
      {disconnectedHint !== null ? (
        <p className="font-mono text-console-11 text-warning">{disconnectedHint}</p>
      ) : null}
    </span>
  );
}

/** Why a Pi listing gave no suggestions, or null when it listed models. */
function piCatalogNotice(catalog: ProviderModelCatalog | undefined): string | null {
  switch (catalog?.state) {
    case undefined:
      return 'Model list unavailable — free text is fine.';
    case 'not_connected':
      return 'No Pi backend is connected for this scope — free text is fine.';
    case 'unsupported':
      return 'Pi cannot list its models — free text is fine.';
    case 'failed':
      return `Model lookup failed: ${catalog.reason} — free text is fine.`;
    case 'models':
      return null;
  }
}

/** Pi dropdown footer: overflow count, the empty states, and the backend filter toggle. */
function PiDropdownFooter({
  pi,
  optionCount,
  catalog,
  filterable,
  showAll,
  onToggleShowAll,
}: {
  pi: PiPickerResult;
  optionCount: number;
  catalog: ProviderModelCatalog | undefined;
  filterable: boolean;
  showAll: boolean;
  onToggleShowAll: () => void;
}): ReactElement {
  const notice = piCatalogNotice(catalog);
  return (
    <>
      {pi.matchTotal > optionCount ? (
        <p className="px-3 py-1.5 font-mono text-console-11 text-text-tertiary">
          …{pi.matchTotal - optionCount} more — keep typing to narrow.
        </p>
      ) : null}
      {/* A listing that gave no models (still loading, not connected, failed) is NOT
          "no match": it says why instead. */}
      {notice !== null ? (
        <p className="px-3 py-2 font-mono text-console-11 text-text-tertiary">{notice}</p>
      ) : null}
      {notice === null && pi.matchTotal === 0 && pi.hiddenByFilter === 0 ? (
        <p className="px-3 py-2 font-mono text-console-11 text-text-tertiary">
          No listed match — custom models.json refs are fine as free text.
        </p>
      ) : null}
      {filterable ? (
        <button type="button" onClick={onToggleShowAll} className={FOOTER_BUTTON_CLASS}>
          {showAll
            ? 'Show connected backends only'
            : `Show all backends${pi.hiddenByFilter > 0 ? ` (${String(pi.hiddenByFilter)} more match)` : ''}`}
        </button>
      ) : null}
    </>
  );
}
