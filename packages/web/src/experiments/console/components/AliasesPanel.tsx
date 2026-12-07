import { useEffect, useRef, useState, type ReactElement } from 'react';
import * as skill from '../skills';
import type {
  AliasRowForm,
  PiModelInfo,
  ProviderInfo,
  ProviderKeyList,
  SafeConfigAliases,
  SettingsScope,
  UpdateAliasesBody,
  UserAiPrefProblem,
  UserAiPrefs,
} from '../skills';
import { useEntity } from '../store/cache';
import { K } from '../store/keys';
import { providerOptionHint } from '../lib/agent-status';
import { effortOptionsForAgent, normalizeEffortForAgent } from '../lib/model-options';
import { changedEntries, useSettingsSave } from '../lib/use-settings-save';
import { DroppedEntriesNotice } from './DroppedEntriesNotice';
import { UnusablePrefsNotice } from './UnusablePrefsNotice';
import { SettingsSection } from './SettingsSection';
import { UserScopeSlot, userScopeStatus } from './ScopeToggle';
import {
  INPUT_CLASS,
  SELECT_CLASS,
  SelectShell,
  UninstalledProviderOption,
} from './SettingsFormPrimitives';
import { ModelPickerField } from './ModelPickerField';

/**
 * Editor for `@custom` model aliases in two scopes: "This install" writes
 * PATCH /api/config/aliases → ~/.archon/config.yaml (ungated), "Just me"
 * writes the caller's per-user prefs row via PATCH /api/auth/me/ai-prefs/aliases.
 * The "Just me" scope follows ModelTiersPanel: hidden on a 401, reported on
 * any other prefs read failure. Removing a row (or renaming) sends a
 * `null` for the old name — the routes apply a per-key merge.
 */
export function AliasesPanel(): ReactElement {
  const { data: config, error: configError } = useEntity(K.config, skill.getConfig);
  const { data: providers, error: providersError } = useEntity<ProviderInfo[]>(
    K.providers,
    skill.listProviders
  );
  const { data: userPrefs, error: userPrefsError } = useEntity<UserAiPrefs>(
    K.userAiPrefs,
    skill.getUserAiPrefs
  );
  // Agent credential matrix for readiness hints in the provider dropdowns.
  // Shares the AgentsPanel cache key (one fetch); a 401/error means no hints.
  const { data: keyData } = useEntity<ProviderKeyList>(
    K.providerConnections,
    skill.listProviderKeys
  );
  // Pi catalog for the model picker's suggestions + cost hints. Best-effort:
  // the server returns [] when the catalog can't load; an error means no hints.
  const { data: piModels } = useEntity<PiModelInfo[]>(K.piModels, skill.listPiModels);

  const userScope = userScopeStatus(userPrefsError);
  const [selectedScope, setScope] = useState<SettingsScope>('install');
  // Without per-user prefs the editor is install-only, so it never labels
  // install values as "Just me".
  const scope: SettingsScope = userScope.kind === 'available' ? selectedScope : 'install';

  const [rows, setRows] = useState<AliasRowForm[] | null>(null);
  const baselineRef = useRef('');
  const baselineNamesRef = useRef<string[]>([]);
  useEffect(() => {
    if (config === undefined) return;
    if (scope === 'user' && userPrefs === undefined) return;
    const map =
      scope === 'user' ? userPrefs?.aliases : (config.config as SafeConfigAliases).aliases;
    const seeded = skill.seedAliasRows(map);
    setRows(seeded);
    baselineRef.current = JSON.stringify(seeded);
    baselineNamesRef.current = Object.keys(map ?? {});
  }, [config, userPrefs, scope]);

  const { saving, saveError, dropped, saveInstall, saveUser } = useSettingsSave(
    userPrefs,
    'Failed to save aliases.'
  );

  const loadError = configError ?? providersError;
  if (loadError !== undefined) {
    return (
      <SettingsSection title="Model Aliases">
        <p className="font-mono text-console-11 text-error">{loadError.message}</p>
      </SettingsSection>
    );
  }
  if (rows === null || providers === undefined || config === undefined) {
    return (
      <SettingsSection title="Model Aliases">
        <p className="font-mono text-console-11 text-text-tertiary">Loading…</p>
      </SettingsSection>
    );
  }

  const dirty = JSON.stringify(rows) !== baselineRef.current;

  const setRow = (index: number, partial: Partial<AliasRowForm>): void => {
    setRows(rs => (rs === null ? rs : rs.map((r, i) => (i === index ? { ...r, ...partial } : r))));
  };
  const removeRow = (index: number): void => {
    setRows(rs => (rs === null ? rs : rs.filter((_, i) => i !== index)));
  };
  const addRow = (): void => {
    setRows(rs =>
      rs === null
        ? rs
        : [...rs, { name: '@', provider: providers[0]?.id ?? '', model: '', effort: '' }]
    );
  };

  const onSave = (): void => {
    // Built inside the save, which reports a name the form rejects.
    const build = (): UpdateAliasesBody => skill.buildAliasesUpdate(rows, baselineNamesRef.current);
    if (scope === 'install') {
      void saveInstall(async () => skill.updateAliases(build()));
      return;
    }
    void saveUser(async () =>
      skill.updateUserAliases({ aliases: changedEntries(build().aliases, userPrefs?.aliases) })
    );
  };

  // A write that names no alias still removes the stored ones that are not valid.
  const onRemove = ({ name }: UserAiPrefProblem): void => {
    setScope('user');
    void saveUser(() =>
      skill.updateUserAliases({ aliases: name === undefined ? {} : { [name]: null } })
    );
  };

  return (
    <SettingsSection title="Model Aliases">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <p className="min-w-65 flex-1 text-console-13 leading-relaxed text-text-tertiary">
          Custom <code className="font-mono">@name</code> refs usable in workflow{' '}
          <code className="font-mono">model:</code> fields (e.g.{' '}
          <code className="font-mono">@fast</code>).
          {scope === 'user' ? ' Your aliases override install aliases with the same name.' : ''}
        </p>
        <UserScopeSlot status={userScope} scope={scope} onChange={setScope} />
      </div>

      <UnusablePrefsNotice
        part="aliases"
        status={userScope}
        prefs={userPrefs}
        scope={scope}
        // Both actions load the rows again, which would discard an unsaved edit.
        disabled={dirty || saving}
        onEdit={() => {
          setScope('user');
        }}
        onRemove={onRemove}
      />

      {rows.length === 0 ? (
        <p className="mb-3 font-mono text-console-11 text-text-tertiary">
          No aliases yet{scope === 'user' ? ' (just you)' : ''}.
        </p>
      ) : (
        <div className="flex flex-col gap-2.75">
          {rows.map((row, i) => {
            const effortOptions = effortOptionsForAgent(row.provider, providers);
            return (
              <div
                // Index key is intentional: rows are positional edit buffers and
                // names are editable (a name key would remount mid-keystroke).
                key={i}
                className="flex flex-wrap items-center gap-3.5 rounded-xl border border-border bg-surface-elevated p-4"
              >
                <input
                  value={row.name}
                  onChange={e => {
                    setRow(i, { name: e.target.value });
                  }}
                  placeholder="@fast"
                  aria-label="Alias name"
                  className={`${INPUT_CLASS} w-30 shrink-0`}
                />
                <SelectShell className="w-37.5 shrink-0">
                  <select
                    value={row.provider}
                    onChange={e => {
                      // Carry effort across the switch only when the new agent's
                      // vocabulary accepts it (see ModelTiersPanel).
                      const provider = e.target.value;
                      setRow(i, {
                        provider,
                        effort: normalizeEffortForAgent(provider, row.effort, providers),
                      });
                    }}
                    aria-label="Provider"
                    className={SELECT_CLASS}
                  >
                    <UninstalledProviderOption provider={row.provider} providers={providers} />
                    {providers.map(p => (
                      <option key={p.id} value={p.id}>
                        {p.displayName}
                        {providerOptionHint(keyData?.agents, p.id)}
                      </option>
                    ))}
                  </select>
                </SelectShell>
                <ModelPickerField
                  // Re-key per agent so picker-internal state never bleeds
                  // across a provider switch.
                  key={row.provider}
                  agentId={row.provider}
                  value={row.model}
                  onChange={v => {
                    setRow(i, { model: v });
                  }}
                  placeholder="model (e.g. opus, gpt-6.1-terra)"
                  ariaLabel="Model"
                  className="min-w-35 flex-1"
                  agents={keyData?.agents}
                  piModels={piModels}
                />
                {effortOptions !== null ? (
                  <SelectShell className="w-27.5 shrink-0">
                    <select
                      value={row.effort}
                      onChange={e => {
                        setRow(i, {
                          effort: effortOptions.find(option => option === e.target.value) ?? '',
                        });
                      }}
                      aria-label="Effort"
                      className={SELECT_CLASS}
                    >
                      <option value="">effort</option>
                      {effortOptions.map(o => (
                        <option key={o} value={o}>
                          {o}
                        </option>
                      ))}
                    </select>
                  </SelectShell>
                ) : null}
                <button
                  type="button"
                  onClick={() => {
                    removeRow(i);
                  }}
                  aria-label={`Remove alias ${row.name}`}
                  className="shrink-0 rounded border border-border px-2.5 py-1.5 text-console-11 text-text-secondary transition-colors hover:border-border-bright hover:text-text-primary"
                >
                  Remove
                </button>
              </div>
            );
          })}
        </div>
      )}

      {scope === 'user' ? <DroppedEntriesNotice column="aliases" dropped={dropped} /> : null}

      <div className="mt-4.5 flex items-center justify-between gap-3">
        <button
          type="button"
          onClick={addRow}
          className="rounded-lg border border-border px-3 py-1.5 font-mono text-console-12 font-semibold text-text-secondary transition-colors hover:border-border-bright hover:text-text-primary"
        >
          + Add alias
        </button>
        <div className="flex items-center gap-3">
          {saveError !== null ? (
            <span className="font-mono text-console-11 text-error">{saveError}</span>
          ) : null}
          <button
            type="button"
            onClick={onSave}
            disabled={!dirty || saving}
            className="brand-bar rounded-lg px-4.5 py-2.5 text-console-13 font-bold text-white shadow-[0_8px_22px_-10px_color-mix(in_oklch,var(--brand-magenta),transparent_20%)] transition-all hover:-translate-y-px hover:brightness-110 disabled:translate-y-0 disabled:opacity-40 disabled:shadow-none"
          >
            {saving ? 'Saving…' : 'Save changes'}
          </button>
        </div>
      </div>
    </SettingsSection>
  );
}
