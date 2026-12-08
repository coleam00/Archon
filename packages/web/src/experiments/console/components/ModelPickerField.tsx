import { useState, type ReactElement } from 'react';
import type { AgentCredentials, PiModelInfo } from '../skills';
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

/** Cap on rendered Pi suggestions — the catalog is ~920 models. */
const PI_SUGGESTION_LIMIT = 30;

const DROPDOWN_CLASS =
  // Same elevation recipe as ProjectRow's context menu (the console's other
  // floating dropdown).
  'absolute left-0 right-0 top-full z-20 mt-1 max-h-60 overflow-y-auto rounded-lg border border-border bg-surface-elevated shadow-[0_18px_44px_-18px_rgba(0,0,0,0.85)]';
const OPTION_CLASS =
  // Stacked two-line row (same shape as ArtifactPanel's list rows): the model
  // name is the primary identifier and keeps the full row width; the
  // cost/context hint rides a muted second line so it can never crowd the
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
  /** Pi catalog (K.piModels) — best-effort, undefined/[] means no Pi suggestions. */
  piModels?: PiModelInfo[];
}

/**
 * Agent-aware model input (#1957). One component, two shapes:
 * - Pi: searchable picker over the baked catalog, default-filtered to usable
 *   backends per the agents matrix, with an explicit "show all backends"
 *   toggle. Cost/context/reasoning hints ride each suggestion and the exact
 *   match. Custom models.json providers are free-typed.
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
  piModels,
}: ModelPickerFieldProps): ReactElement {
  const [open, setOpen] = useState(false);
  // Pi only: include backends without a usable credential in the suggestions.
  const [showAll, setShowAll] = useState(false);
  const shape = modelPickerShape(agentId);

  // Suggestions per shape; the field's text doubles as the search query.
  const backends = shape === 'pi' ? usablePiBackends(agents) : null;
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
              catalogLoaded={piModels !== undefined}
              filterable={backends !== null}
              showAll={showAll}
              onToggleShowAll={() => {
                setShowAll(s => !s);
              }}
            />
          ) : null}
        </div>
      ) : null}

      {exactPi !== undefined ? (
        <p className="font-mono text-console-11 text-text-tertiary">{piModelHint(exactPi)}</p>
      ) : null}
      {disconnectedHint !== null ? (
        <p className="font-mono text-console-11 text-warning">{disconnectedHint}</p>
      ) : null}
    </span>
  );
}

/** Pi dropdown footer: overflow count, the two empty states, and the backend filter toggle. */
function PiDropdownFooter({
  pi,
  optionCount,
  catalogLoaded,
  filterable,
  showAll,
  onToggleShowAll,
}: {
  pi: PiPickerResult;
  optionCount: number;
  catalogLoaded: boolean;
  filterable: boolean;
  showAll: boolean;
  onToggleShowAll: () => void;
}): ReactElement {
  return (
    <>
      {pi.matchTotal > optionCount ? (
        <p className="px-3 py-1.5 font-mono text-console-11 text-text-tertiary">
          …{pi.matchTotal - optionCount} more — keep typing to narrow.
        </p>
      ) : null}
      {/* Two distinct empty states: an undefined catalog (still
          loading, or the fetch failed — all panels read K.piModels
          best-effort and drop the error) is NOT "no match". */}
      {!catalogLoaded ? (
        <p className="px-3 py-2 font-mono text-console-11 text-text-tertiary">
          Catalog unavailable — free text is fine.
        </p>
      ) : null}
      {catalogLoaded && pi.matchTotal === 0 && pi.hiddenByFilter === 0 ? (
        <p className="px-3 py-2 font-mono text-console-11 text-text-tertiary">
          No catalog match — custom models.json refs are fine as free text.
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
