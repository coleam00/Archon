import { useEffect, useRef, useState } from 'react';

interface StoredForm<T> {
  /** Null until the stored values have loaded. */
  form: T | null;
  setForm: (edit: (form: T) => T) => void;
  dirty: boolean;
  /** Loads the stored values again after a save, which may store less than the form held. */
  reset: () => void;
}

/**
 * An editable copy of `stored`. It loads again when those values or `scope` change, not when the
 * response they came in does: the panels share one read, and a save in one must not discard an
 * unsaved edit in another.
 */
export function useStoredForm<T>(stored: T | undefined, scope = ''): StoredForm<T> {
  const [draft, setDraft] = useState<{ form: T; baseline: string } | null>(null);
  const [resets, setResets] = useState(0);
  const latest = useRef(stored);
  latest.current = stored;
  const values = JSON.stringify(stored);
  useEffect(() => {
    if (values === undefined || latest.current === undefined) return;
    setDraft({ form: latest.current, baseline: values });
  }, [values, scope, resets]);

  return {
    form: draft?.form ?? null,
    setForm: edit => {
      setDraft(d => (d === null ? d : { ...d, form: edit(d.form) }));
    },
    dirty: draft !== null && JSON.stringify(draft.form) !== draft.baseline,
    reset: () => {
      setResets(n => n + 1);
    },
  };
}
