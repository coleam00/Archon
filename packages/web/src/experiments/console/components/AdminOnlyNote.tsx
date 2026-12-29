import type { ReactElement } from 'react';

/** Why the controls beside it are missing (`useMayAdminister`), or nothing. */
export function AdminOnlyNote({ note }: { note: string | null }): ReactElement | null {
  if (note === null) return null;
  return <p className="mb-3 font-mono text-console-11 text-text-tertiary">{note}</p>;
}
