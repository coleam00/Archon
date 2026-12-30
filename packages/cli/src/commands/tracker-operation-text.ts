/**
 * How the tracker operation (`tracker release`) reads as CLI text. The command itself is
 * the operator table's (`./operator-operations`).
 */
import type { trackerOperationEntries } from '@archon/core/operations/tracker-operations';
import type { OperationText } from './operator-operations';

type TrackerEntries = typeof trackerOperationEntries;

/** What each tracker operation prints. */
export const TRACKER_OPERATION_TEXT: {
  [Name in keyof TrackerEntries]: OperationText<TrackerEntries[Name]>;
} = {
  trackerRelease: {
    text: async ({ project, outcome }) =>
      outcome === 'released' ? `Released the pass on ${project}.` : `No pass holds ${project}.`,
  },
};
