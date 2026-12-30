/**
 * How `landing record` reads as CLI text: what creating the branch did, when a start point
 * was given, then the branch the item lands on. The command itself is the operator table's
 * (`./operator-operations`).
 */
import type { landingOperationEntries } from '@archon/core/operations/landing-operations';
import { projectLabel } from '@archon/workflows/schemas/registered-project';
import type { OperationText } from './operator-operations';

type LandingEntries = typeof landingOperationEntries;

export const LANDING_OPERATION_TEXT: {
  [Name in keyof LandingEntries]: OperationText<LandingEntries[Name]>;
} = {
  landingRecord: {
    text: async ({ landing, item, create }, store) => {
      const project = projectLabel(item.projectKey, await store.getProjectByKey(item.projectKey));
      const created =
        create === null
          ? ''
          : create.status === 'created'
            ? `Created ${landing.branch} on ${create.remote} (${create.commit.slice(0, 12)}). `
            : `${landing.branch} already exists on ${create.remote}; left as it is. `;
      return `${created}Item ${item.key} of project ${project} lands on ${landing.branch}.`;
    },
  },
};
