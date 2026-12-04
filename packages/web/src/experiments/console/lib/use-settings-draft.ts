import { useLayoutEffect, useState } from 'react';
import type { SettingsScope } from '../primitives/settings';

/** A refresh of the shared config can return a fresh object for a sibling panel's unchanged fields. */
export function useSettingsDraft<T extends object>(scope: SettingsScope, saved: T | null) {
  const [draft, setDraft] = useState<T | null>(null);
  const baseline = JSON.stringify(saved);
  useLayoutEffect(() => {
    setDraft(null);
  }, [scope, baseline]);

  return {
    value: draft ?? saved,
    dirty: draft !== null && JSON.stringify(draft) !== baseline,
    edit: (next: T) => setDraft(next),
    reset: () => setDraft(null),
  };
}
