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
import { get, invalidate, reload } from '../store/cache';
import { K } from '../store/keys';
import { errorDetail } from './http';
import { effortOffered, effortOptionsForAgent, effortOptionsForModel } from './model-options';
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

/** The model listing a Settings model field loaded for a provider and scope, if any. */
export function cachedModelCatalog(
  providerId: string,
  scope: SettingsScope
): ProviderModelCatalog | undefined {
  return get(K.providerModels(providerId, scope)) as ProviderModelCatalog | undefined;
}

/**
 * What a tiers or aliases save sends: the changed entries, each without an effort its model does
 * not offer according to the listing its field loaded. Without a listing the effort is kept: the
 * picker loads it as soon as the model field or its effort select is opened.
 */
export function entriesToSave(
  update: Record<string, TierEntry | null | undefined>,
  stored: Record<string, TierEntry | undefined> | undefined,
  scope: SettingsScope,
  providers: readonly Pick<ProviderInfo, 'id' | 'effortLevels'>[]
): Record<string, TierEntry | null> {
  const entries = changedEntries(update, stored);
  for (const [name, entry] of Object.entries(entries)) {
    if (entry?.effort === undefined) continue;
    const offered = effortOptionsForModel(
      effortOptionsForAgent(entry.provider, providers),
      cachedModelCatalog(entry.provider, scope),
      entry.model
    );
    if (!effortOffered(entry.effort, offered)) {
      entries[name] = { provider: entry.provider, model: entry.model };
    }
  }
  return entries;
}
