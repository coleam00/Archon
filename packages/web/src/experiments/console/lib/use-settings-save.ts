import { useState } from 'react';
import * as skill from '../skills';
import type {
  ConfigResponse,
  ProviderInfo,
  ProviderModelCatalog,
  SettingsScope,
  TierEntry,
  UpdatedUserAiPrefs,
  UserAiPrefs,
} from '../skills';
import { invalidate, reload, settled } from '../store/cache';
import { K } from '../store/keys';
import { errorDetail } from './http';
import {
  constrainingCatalog,
  effortOffered,
  effortOptionsForAgent,
  effortOptionsForModel,
  type EffortOption,
} from './model-options';
import { useCancelledRef } from './use-cancelled-ref';

interface SettingsSave {
  saving: boolean;
  saveError: string | null;
  /** The stored entries the last "Just me" save removed because they were not valid. */
  dropped: UpdatedUserAiPrefs['dropped'];
  saveInstall: (write: () => Promise<ConfigResponse>) => Promise<void>;
  saveUser: (write: () => Promise<UpdatedUserAiPrefs>) => Promise<void>;
}

/** The saves of a panel that edits the install's tiers or aliases and the user's own. */
export function useSettingsSave(
  shown: UserAiPrefs | undefined,
  failure: string,
  resetForm: () => void
): SettingsSave {
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [dropped, setDropped] = useState<UpdatedUserAiPrefs['dropped']>();
  // Guard async setState after unmount (mirrors AgentsPanel's cards).
  const cancelledRef = useCancelledRef();

  const save = async (write: () => Promise<void>): Promise<void> => {
    setSaving(true);
    setSaveError(null);
    setDropped(undefined);
    try {
      await write();
      if (!cancelledRef.current) resetForm();
    } catch (e: unknown) {
      if (cancelledRef.current) return;
      setSaveError(e instanceof Error ? errorDetail(e) : failure);
    } finally {
      if (!cancelledRef.current) setSaving(false);
    }
  };

  return {
    saving,
    saveError,
    dropped,
    saveInstall: write =>
      save(async () => {
        await write();
        await reload(K.config, skill.getConfig);
      }),
    saveUser: write =>
      save(async () => {
        const saved = await write();
        // Show the response first, so the next save can unset what this one stored. Only a read
        // says what still cannot be used, so the problems already shown stay until it lands.
        await reload(K.userAiPrefs, () => Promise.resolve({ ...saved, problems: shown?.problems }));
        invalidate(K.userAiPrefs); // the other panel's save may be newer than this response
        if (!cancelledRef.current) setDropped(saved.dropped);
      }),
  };
}

/**
 * The entries of a tiers or aliases update that are not already stored as they are, or already
 * unset. The server refuses a whole write when one entry's provider is not installed, so sending
 * an untouched entry would block saving another, in either scope. A blank "Just me" row may
 * stand for a stored entry that is not valid, which the server reports removing. The forms trim
 * what they send, so the stored values compare trimmed.
 */
export function changedEntries(
  update: Record<string, TierEntry | null | undefined>,
  stored: Record<string, TierEntry | undefined> | undefined
): Record<string, TierEntry | null> {
  const changed: Record<string, TierEntry | null> = {};
  for (const [name, entry] of Object.entries(update)) {
    if (entry === undefined) continue;
    const current = stored?.[name];
    const same =
      entry?.provider === current?.provider.trim() &&
      entry?.model === current?.model.trim() &&
      entry?.effort === current?.effort;
    if (!same) changed[name] = entry;
  }
  return changed;
}

/**
 * Whether `effort` may be saved with `model`: it is blank, or one of the levels the provider's
 * listing for `scope` reports for that model. A save makes no lookup of its own: it reads the
 * listing a field opened, waiting for a lookup still in flight (a refresh, a field just opened).
 * A lookup that settles without levels for the model (no connection, unsupported, failed) keeps
 * the effort on the provider's ladder. With no listing opened at all, the effort is kept unless
 * the row was moved to this provider (`movedHere`): that pairing was never checked.
 */
export async function effortSavable(
  providerId: string,
  scope: SettingsScope,
  ladder: readonly EffortOption[] | null,
  model: string,
  effort: string,
  movedHere: boolean
): Promise<boolean> {
  if (effort === '') return true;
  const lookup = await settled<ProviderModelCatalog>(K.providerModels(providerId, scope));
  if (lookup.data === undefined && lookup.error === undefined) return !movedHere;
  return effortOffered(effort, effortOptionsForModel(ladder, constrainingCatalog(lookup), model));
}

/**
 * What a tiers or aliases save sends: the changed entries, each without an effort its model does
 * not offer (`effortSavable`).
 */
export async function entriesToSave(
  update: Record<string, TierEntry | null | undefined>,
  stored: Record<string, TierEntry | undefined> | undefined,
  scope: SettingsScope,
  providers: readonly Pick<ProviderInfo, 'id' | 'effortLevels'>[]
): Promise<Record<string, TierEntry | null>> {
  const entries = changedEntries(update, stored);
  for (const [name, entry] of Object.entries(entries)) {
    if (entry === null) continue;
    const ladder = effortOptionsForAgent(entry.provider, providers);
    const { provider, model, effort = '' } = entry;
    const movedHere = stored?.[name]?.provider.trim() !== provider;
    if (!(await effortSavable(provider, scope, ladder, model, effort, movedHere))) {
      entries[name] = { provider, model };
    }
  }
  return entries;
}
