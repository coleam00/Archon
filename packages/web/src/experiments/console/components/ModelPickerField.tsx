import { useRef, useState, type ReactElement } from 'react';
import * as skill from '../skills';
import type { ProviderModelCatalog, SettingsScope } from '../skills';
import { useEntity, type EntityView } from '../store/cache';
import { K } from '../store/keys';
import { errorDetail } from '../lib/http';
import {
  catalogOptions,
  constrainingCatalog,
  effortOffered,
  effortOptionsForModel,
  listedModels,
  type EffortOption,
  type ModelOption,
} from '../lib/model-options';
import { INPUT_CLASS, SELECT_CLASS, SelectShell } from './SettingsFormPrimitives';

/** Cap on rendered suggestions: a connection can offer hundreds of models. */
const SUGGESTION_LIMIT = 50;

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
const NOTE_CLASS = 'px-3 py-2 font-mono text-console-11 text-text-tertiary';
const FOOTER_BUTTON_CLASS =
  'w-full border-t border-border px-3 py-2 text-left font-mono text-console-11 text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary';

/** The reasoning-level select a model field carries for providers with effort control. */
export interface EffortField {
  value: string;
  onChange: (value: EffortOption | '') => void;
  /** The provider's effort ladder (`effortOptionsForAgent`); null renders no select. */
  ladder: readonly EffortOption[] | null;
  ariaLabel: string;
}

interface ModelPickerFieldProps {
  /** Provider whose listing the field offers; '' (an unset tier row) looks nothing up. */
  providerId: string;
  /** The Settings scope being edited, whose connection the listing comes from. */
  scope: SettingsScope;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
  ariaLabel?: string;
  /** Sizing classes for the field wrapper (e.g. 'min-w-40 flex-1'). */
  className?: string;
  /**
   * The effort this field's model goes with, or null when the field has none. Required, so every
   * picker of a field that has an effort applies the same pick rule to it.
   */
  effort: EffortField | null;
}

/**
 * A Settings model field (Defaults, Model Tiers, Aliases). Its suggestions are the models the
 * provider's connection for `scope` offers (GET /api/providers/{id}/models), the only source of
 * model suggestions in the console, looked up when the field or its effort select is first
 * opened, never on mount. The dropdown is searchable, can be refreshed, and says why it lists
 * nothing. The effort select offers the levels the chosen model reports.
 *
 * Pickers guide, never gate: the input saves any typed ID in every state.
 */
export function ModelPickerField({
  providerId,
  scope,
  value,
  onChange,
  disabled = false,
  placeholder,
  ariaLabel,
  className = '',
  effort,
}: ModelPickerFieldProps): ReactElement {
  const key = K.providerModels(providerId, scope);
  // The listing this field asked for. Keyed, so a provider or scope switch waits to be opened again.
  const [requested, setRequested] = useState<string | null>(null);
  // Refresh asks the provider again; any other load may read the server's kept listing.
  const fresh = useRef(false);
  const listing = useEntity<ProviderModelCatalog>(
    key,
    () => {
      const refresh = fresh.current;
      fresh.current = false;
      return skill.listProviderModels(providerId, scope, refresh);
    },
    { enabled: providerId !== '' && requested === key }
  );
  const refresh = (): void => {
    fresh.current = true;
    listing.refetch();
  };
  const [open, setOpen] = useState(false);
  const request = (): void => {
    setRequested(key);
  };

  const offeredFor = (model: string): readonly EffortOption[] | null =>
    effort === null
      ? null
      : effortOptionsForModel(effort.ladder, constrainingCatalog(listing), model);

  const pick = (o: ModelOption): void => {
    onChange(o.value);
    // A pick is where a level meets its new model: one the model does not offer is cleared here.
    if (effort !== null && !effortOffered(effort.value, offeredFor(o.value))) {
      effort.onChange('');
    }
    setOpen(false);
  };

  const offered = offeredFor(value);

  return (
    <span className={`inline-flex items-center gap-3.5 ${className}`}>
      <span className="relative inline-flex min-w-0 flex-1 flex-col">
        <input
          value={value}
          onChange={e => {
            onChange(e.target.value);
            setOpen(true);
          }}
          onFocus={() => {
            request();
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
        {open && !disabled && providerId !== '' ? (
          // preventDefault keeps focus in the input, so option clicks land
          // before any blur-close — the standard combobox trick.
          <div
            className={DROPDOWN_CLASS}
            onMouseDown={e => {
              e.preventDefault();
            }}
          >
            <Suggestions listing={listing} query={value} onPick={pick} onRefresh={refresh} />
          </div>
        ) : null}
      </span>
      {effort !== null && offered !== null ? (
        <SelectShell className="w-27.5 shrink-0">
          <select
            value={effort.value}
            onFocus={request}
            onChange={e => {
              effort.onChange(offered.find(o => o === e.target.value) ?? '');
            }}
            disabled={disabled}
            aria-label={effort.ariaLabel}
            className={`${SELECT_CLASS} ${disabled ? 'opacity-50' : ''}`}
          >
            <option value="">effort</option>
            {effortOffered(effort.value, offered) ? null : (
              // A stored level the model does not offer stays as stored, shown as not offered:
              // only a model pick clears it (`pick`), and saving does not change it.
              <option value={effort.value} disabled>
                {effort.value} (not offered by this model)
              </option>
            )}
            {offered.map(o => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
          </select>
        </SelectShell>
      ) : null}
    </span>
  );
}

/** The dropdown body: matching models, then why nothing (more) is listed, then Refresh. */
function Suggestions({
  listing,
  query,
  onPick,
  onRefresh,
}: {
  listing: EntityView<ProviderModelCatalog>;
  query: string;
  onPick: (o: ModelOption) => void;
  onRefresh: () => void;
}): ReactElement {
  const models = listedModels(constrainingCatalog(listing));
  const { options, matchTotal } = catalogOptions(models ?? [], query, SUGGESTION_LIMIT);
  const note = listingNote(listing, models?.length ?? 0, matchTotal);
  return (
    <>
      {options.map(o => (
        <button
          key={o.value}
          type="button"
          onClick={() => {
            onPick(o);
          }}
          className={OPTION_CLASS}
        >
          <span className="truncate text-text-primary">{o.value}</span>
          {o.hint !== undefined ? (
            <span className="truncate text-console-10 text-text-tertiary">{o.hint}</span>
          ) : null}
        </button>
      ))}
      {matchTotal > options.length ? (
        <p className={NOTE_CLASS}>{matchTotal - options.length} more, keep typing to narrow.</p>
      ) : null}
      {note !== null ? <p className={NOTE_CLASS}>{note}</p> : null}
      <button type="button" onClick={onRefresh} className={FOOTER_BUTTON_CLASS}>
        Refresh
      </button>
    </>
  );
}

/** Why the listing shows no (matching) models; null when it shows some. The input takes a typed ID in every case. */
function listingNote(
  listing: EntityView<ProviderModelCatalog>,
  listed: number,
  matches: number
): string | null {
  if (listing.error !== undefined) {
    return `Model lookup failed: ${errorDetail(listing.error)}`;
  }
  const catalog = listing.data;
  switch (catalog?.state) {
    case undefined:
      return 'Loading models…';
    case 'not_connected':
      return 'No connection for this scope.';
    case 'unsupported':
      return 'This provider does not list its models.';
    case 'failed':
      return `Model lookup failed: ${catalog.reason}`;
    case 'models':
      if (listed === 0) return 'This connection lists no models.';
      return matches === 0 ? 'No listed match. The ID you typed is saved as typed.' : null;
  }
}
