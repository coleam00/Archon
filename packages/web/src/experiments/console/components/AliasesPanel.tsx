import { useState, type ReactElement } from 'react';
import * as skill from '../skills';
import type {
  AliasRowForm,
  ConfigResponse,
  ProviderInfo,
  ProviderKeyList,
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
import { useModelSettingsAccess } from '../lib/use-may-administer';
import { useStoredForm } from '../lib/use-stored-form';
import { AdminOnlyNote } from './AdminOnlyNote';
import { DroppedEntriesNotice } from './DroppedEntriesNotice';
import { UnusablePrefsNotice } from './UnusablePrefsNotice';
import { SettingsSection } from './SettingsSection';
import { UserScopeSlot, userScopeStatus } from './ScopeToggle';
import {
  INPUT_CLASS,
  SELECT_CLASS,
  SaveBar,
  SelectShell,
  UninstalledProviderOption,
} from './SettingsFormPrimitives';
import { ModelPickerField } from './ModelPickerField';

/** The rows for what `scope` stores, undefined until it has loaded. */
function storedAliases(
  scope: SettingsScope,
  config: ConfigResponse | undefined,
  userPrefs: UserAiPrefs | undefined
): AliasRowForm[] | undefined {
  if (scope === 'user') return userPrefs && skill.seedAliasRows(userPrefs.aliases);
  return config && skill.seedAliasRows(config.config.aliases);
}

/**
 * Editor for `@custom` model aliases in two scopes: "This install" writes
 * PATCH /api/config/aliases → ~/.archon/config.yaml (read-only unless the
 * caller may administer), "Just me" writes the caller's per-user prefs row via
 * PATCH /api/auth/me/ai-prefs/aliases.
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

  const userScope = userScopeStatus(userPrefsError);
  const [selectedScope, setScope] = useState<SettingsScope>('install');
  // Without per-user prefs the editor is install-only, so it never labels
  // install values as "Just me".
  const scope: SettingsScope = userScope.kind === 'available' ? selectedScope : 'install';

  const { readOnly, note } = useModelSettingsAccess(scope);

  const stored = storedAliases(scope, config, userPrefs);
  const { form: rows, setForm: setRows, dirty, reset } = useStoredForm(stored, scope);
  const { saving, saveError, dropped, saveInstall, saveUser } = useSettingsSave(
    userPrefs,
    'Failed to save aliases.',
    reset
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

  const setRow = (index: number, partial: Partial<AliasRowForm>): void => {
    setRows(rs => rs.map((r, i) => (i === index ? { ...r, ...partial } : r)));
  };
  const removeRow = (index: number): void => {
    setRows(rs => rs.filter((_, i) => i !== index));
  };
  const addRow = (): void => {
    setRows(rs => [...rs, { name: '@', provider: providers[0]?.id ?? '', model: '', effort: '' }]);
  };

  const onSave = (): void => {
    // Built inside the save, which reports a name the form rejects. Only changed entries are
    // checked and sent, so a stored name the form would now reject never blocks another alias.
    const build = (): UpdateAliasesBody => {
      const { aliases } = skill.buildAliasesUpdate(rows, stored?.map(r => r.name) ?? []);
      const storedAliases = scope === 'install' ? config.config.aliases : userPrefs?.aliases;
      const changed = changedEntries(aliases, storedAliases);
      for (const [name, entry] of Object.entries(changed)) {
        const nameError = entry === null ? null : skill.aliasNameError(name);
        if (nameError !== null) throw new Error(nameError);
      }
      return { aliases: changed };
    };
    if (scope === 'install') {
      void saveInstall(async () => skill.updateAliases(build()));
      return;
    }
    void saveUser(async () => skill.updateUserAliases(build()));
  };

  // A write that names no alias still removes the stored ones that are not valid.
  const onRemove = ({ name }: UserAiPrefProblem): void => {
    setScope('user');
    void saveUser(() =>
      skill.updateUserAliases({ aliases: name === undefined ? {} : { [name]: null } })
    );
  };

  return (
    <SettingsSection title="Model Aliases" saving={saving}>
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

      <AdminOnlyNote note={note} />
      {rows.length === 0 ? (
        <p className="mb-3 font-mono text-console-11 text-text-tertiary">
          No aliases yet{scope === 'user' ? ' (just you)' : ''}.
        </p>
      ) : (
        <fieldset disabled={readOnly} className="flex min-w-0 flex-col gap-2.75">
          {rows.map((row, i) => (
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
                providerId={row.provider}
                scope={scope}
                value={row.model}
                onChange={v => {
                  setRow(i, { model: v });
                }}
                placeholder="model ID"
                ariaLabel="Model"
                className="min-w-35 flex-1"
                effort={{
                  value: row.effort,
                  onChange: effort => {
                    setRow(i, { effort });
                  },
                  ladder: effortOptionsForAgent(row.provider, providers),
                  ariaLabel: 'Effort',
                }}
              />
              {readOnly ? null : (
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
              )}
            </div>
          ))}
        </fieldset>
      )}

      {scope === 'user' ? <DroppedEntriesNotice column="aliases" dropped={dropped} /> : null}

      {readOnly ? null : (
        <SaveBar dirty={dirty} saving={saving} error={saveError} onSave={onSave}>
          <button
            type="button"
            onClick={addRow}
            className="rounded-lg border border-border px-3 py-1.5 font-mono text-console-12 font-semibold text-text-secondary transition-colors hover:border-border-bright hover:text-text-primary"
          >
            + Add alias
          </button>
        </SaveBar>
      )}
    </SettingsSection>
  );
}
