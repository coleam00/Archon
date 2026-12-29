import * as skill from '../skills';
import type { SettingsScope, Whoami } from '../skills';
import { useEntity } from '../store/cache';
import { K } from '../store/keys';
import { errorDetail } from './http';

/**
 * Whether this caller may change a setting everyone shares, as the server answers it, so a panel
 * offers its controls only to who can use them. The server decides again on every write. `note`
 * says why not, null when they may or the answer has not arrived; `action` completes "Only the
 * operator or an admin may ...".
 */
export function useMayAdminister(action: string): { may: boolean; note: string | null } {
  const { data, error } = useEntity<Whoami>(K.whoami, skill.getWhoami);
  if (data === undefined) {
    return {
      may: false,
      note: error ? `Could not check whether you may ${action}: ${errorDetail(error)}` : null,
    };
  }
  return {
    may: data.mayAdmin,
    note: data.mayAdmin ? null : `Only the operator or an admin may ${action}.`,
  };
}

/** {@link useMayAdminister} for a panel of model settings: what is "Just me" is always editable. */
export function useModelSettingsAccess(scope: SettingsScope): {
  readOnly: boolean;
  note: string | null;
} {
  const { may, note } = useMayAdminister("change the install's model settings");
  return scope === 'user' ? { readOnly: false, note: null } : { readOnly: !may, note };
}
