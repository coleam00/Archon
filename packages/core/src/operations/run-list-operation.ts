/**
 * Listing the install's runs (`archon workflow runs`): the implementation of its declaration in
 * `./operator-declarations`; the operator table holds it. The page is `readRunList`'s
 * (`../workflows/run-list-read`), which `archon workflow status` reads too. It says what a run is
 * and where it stands, not what it needs: that is `attentionFeed`, whose queue this never builds.
 */
import { RunListCursorError } from '@archon/workflows/run-list';
import {
  LIVE_WORKFLOW_STATUSES,
  workflowRunStatusSchema,
} from '@archon/workflows/schemas/workflow-run';
import { z } from 'zod';
import { readRunList, runListSchema, type RunListReadStore } from '../workflows/run-list-read';
import { listScopeInput, readListedProjects } from './listed-projects';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { RUN_LIST_LIMIT } from './operator-declarations/run-list';
import {
  projectAmbiguousRefusalSchema,
  projectTargetRefusals,
  unknownProjectRefusalSchema,
  type RunTargetDeps,
} from './run-target';

const runListRefusals = refusalSet({
  name: 'RunListRefusal',
  schema: z.discriminatedUnion('code', [
    unknownProjectRefusalSchema,
    projectAmbiguousRefusalSchema,
    inputInvalidRefusalSchema,
  ]),
  byCode: { ...projectTargetRefusals },
});

const runListInputSchema = z
  .strictObject({
    ...listScopeInput,
    status: z
      .array(workflowRunStatusSchema)
      .min(1)
      .optional()
      .describe(
        `Only the runs in one of these statuses (${workflowRunStatusSchema.options.join(', ')}); without it, every status. A run that has not ended is ${LIVE_WORKFLOW_STATUSES.join(' or ')}`
      ),
    open: z
      .literal(true)
      .optional()
      .describe(
        'Only the failed runs nobody took over: no other run adopted or superseded them, and their item was not ended; not with status'
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(RUN_LIST_LIMIT.max, {
        error: `At most ${String(RUN_LIST_LIMIT.max)} runs a page: pass next of one page as after to read the following one`,
      })
      .optional()
      .describe(
        `How many runs to list, newest start first (default ${String(RUN_LIST_LIMIT.default)}, at most ${String(RUN_LIST_LIMIT.max)}); total counts every match`
      ),
    after: z
      .string()
      .min(1)
      .optional()
      .describe(
        'The following page: next of the page before, with the same project, status and open'
      ),
  })
  .refine(input => !(input.project !== undefined && input.all === true), {
    message: 'Use project or all, not both',
  })
  .refine(input => !(input.open === true && input.status !== undefined), {
    message: 'Use open or status, not both: open runs are failed ones',
  });

/** Anyone may list the runs. */
const runList = operationOver<{
  runLists: { store: RunListReadStore };
  runTargets: Pick<RunTargetDeps['runTargets'], 'codebases'>;
}>()(operatorDeclarations.runList, {
  input: runListInputSchema,
  result: runListSchema,
  refusals: {
    set: runListRefusals,
    codes: ['unknown_project', 'project_ambiguous', 'input_invalid'],
  },
  run: async ({ runLists: { store }, runTargets }, input) => {
    const found = await readListedProjects(runTargets.codebases, input.project);
    if (!found.ok) return runListRefusals.refuse(found.refusal);
    try {
      const { list } = await readRunList(store, found.projects, {
        statuses: input.status,
        open: input.open,
        after: input.after,
        limit: input.limit ?? RUN_LIST_LIMIT.default,
      });
      return { ok: true, result: list };
    } catch (error) {
      if (!(error instanceof RunListCursorError)) throw error;
      return runListRefusals.refuse({
        code: 'input_invalid',
        message: 'after: not a next this list returned; leave it out to start from the newest run',
      });
    }
  },
});

/** The run list operation; an entry on the operator table. */
export const runListOperationEntries = { runList } as const;
