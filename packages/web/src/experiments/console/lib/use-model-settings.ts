import { useState } from 'react';
import { userScopeStatus, type UserScopeStatus } from '../components/ScopeToggle';
import * as skill from '../skills';
import type {
  ConfigResponse,
  ProviderInfo,
  ProviderKeyList,
  SettingsScope,
  UserAiPrefs,
} from '../skills';
import { useEntity } from '../store/cache';
import { K } from '../store/keys';
import { useModelSettingsAccess } from './use-may-administer';

export interface ModelSettings {
  config: ConfigResponse | undefined;
  providers: ProviderInfo[] | undefined;
  userPrefs: UserAiPrefs | undefined;
  /** Agent credential matrix for readiness hints; undefined, so no hints, on a 401 or error. */
  keyData: ProviderKeyList | undefined;
  /** Why the panel cannot show anything: the config or the providers did not load. */
  loadError: Error | undefined;
  userScope: UserScopeStatus;
  scope: SettingsScope;
  setScope: (scope: SettingsScope) => void;
  readOnly: boolean;
  note: string | null;
}

/** What a panel of model settings reads, which scope it edits, and whether that may be edited. */
export function useModelSettings(): ModelSettings {
  const { data: config, error: configError } = useEntity(K.config, skill.getConfig);
  const { data: providers, error: providersError } = useEntity<ProviderInfo[]>(
    K.providers,
    skill.listProviders
  );
  const { data: userPrefs, error: userPrefsError } = useEntity<UserAiPrefs>(
    K.userAiPrefs,
    skill.getUserAiPrefs
  );
  // Shares the AgentsPanel cache key (one fetch).
  const { data: keyData } = useEntity<ProviderKeyList>(
    K.providerConnections,
    skill.listProviderKeys
  );

  const userScope = userScopeStatus(userPrefsError);
  const [selectedScope, setScope] = useState<SettingsScope>('install');
  // Without per-user prefs the editor is install-only, so it never labels
  // install values as "Just me".
  const scope: SettingsScope = userScope.kind === 'available' ? selectedScope : 'install';

  return {
    config,
    providers,
    userPrefs,
    keyData,
    loadError: configError ?? providersError,
    userScope,
    scope,
    setScope,
    ...useModelSettingsAccess(scope),
  };
}
