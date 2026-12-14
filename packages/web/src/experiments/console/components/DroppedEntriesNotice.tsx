import { type ReactElement } from 'react';
import type { UpdatedUserAiPrefs } from '../skills';

/**
 * Names the stored entries a "Just me" save removed because they were not valid, in the words
 * `archon ai` prints.
 */
export function DroppedEntriesNotice({
  column,
  dropped,
}: {
  column: 'tiers' | 'aliases';
  dropped: UpdatedUserAiPrefs['dropped'];
}): ReactElement | null {
  if (dropped === undefined) return null;
  return (
    <p role="status" className="mt-3 font-mono text-console-11 text-text-secondary">
      {dropped.kind === 'all'
        ? `The stored ${column} could not be parsed, so all of them were removed.`
        : `Also removed stored ${column} that were not valid: ${dropped.names.map(name => `'${name}'`).join(', ')}.`}
    </p>
  );
}
