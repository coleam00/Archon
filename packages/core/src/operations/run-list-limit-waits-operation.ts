/**
 * Listing the waits for a provider's limit in a window (`archon workflow limit-waits`): the
 * implementation of its declaration in `./operator-declarations`; the operator table holds it.
 */
import { limitWaitListSchema, readLimitWaits } from '@archon/workflows/limit-waits';
import {
  DEFAULT_METRICS_WINDOW_DAYS,
  MetricsQueryError,
  resolveMetricsWindow,
} from '@archon/workflows/metrics';
import type { IWorkflowStore } from '@archon/workflows/store';
import { z } from 'zod';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { listScopeInput, readListedProjects } from './listed-projects';
import { operatorDeclarations } from './operator-declarations';
import { RUN_LIST_LIMIT } from './operator-declarations/run-list';
import {
  projectAmbiguousRefusalSchema,
  projectTargetRefusals,
  unknownProjectRefusalSchema,
  type RunTargetDeps,
} from './run-target';

const runListLimitWaitsRefusals = refusalSet({
  name: 'RunListLimitWaitsRefusal',
  schema: z.discriminatedUnion('code', [
    unknownProjectRefusalSchema,
    projectAmbiguousRefusalSchema,
    inputInvalidRefusalSchema,
  ]),
  byCode: { ...projectTargetRefusals },
});

const runListLimitWaitsInputSchema = z
  .strictObject({
    since: z
      .string()
      .min(1)
      .optional()
      .describe(
        `The window goes from this time to now: a duration back from now such as 40m, 24h, 7d or 2w, or an ISO date or time (default ${String(DEFAULT_METRICS_WINDOW_DAYS)} days back). Every wait that overlaps it is listed, and only the part inside it is counted`
      ),
    ...listScopeInput,
    limit: z
      .number()
      .int()
      .min(1)
      .max(RUN_LIST_LIMIT.max)
      .optional()
      .describe(
        `How many waits to list, newest first (default ${String(RUN_LIST_LIMIT.default)}); total and totalWaitedMs cover every match`
      ),
  })
  .refine(input => !(input.project !== undefined && input.all === true), {
    message: 'Use project or all, not both',
  });

/** Anyone may read how long runs waited for a provider's limit. */
const runListLimitWaits = operationOver<{
  runLists: {
    store: Pick<
      IWorkflowStore,
      'listWaitStarts' | 'listEventsForRuns' | 'getWorkflowRunItemIds' | 'getItem'
    >;
  };
  runTargets: Pick<RunTargetDeps['runTargets'], 'codebases'>;
}>()(operatorDeclarations.runListLimitWaits, {
  input: runListLimitWaitsInputSchema,
  result: limitWaitListSchema,
  refusals: {
    set: runListLimitWaitsRefusals,
    codes: ['unknown_project', 'project_ambiguous', 'input_invalid'],
  },
  run: async (deps, input) => {
    let window: { since: Date; until: Date };
    try {
      window = resolveMetricsWindow(input.since === undefined ? {} : { since: input.since });
    } catch (error) {
      if (!(error instanceof MetricsQueryError)) throw error;
      return runListLimitWaitsRefusals.refuse({ code: 'input_invalid', message: error.message });
    }
    const found = await readListedProjects(deps.runTargets.codebases, input.project);
    if (!found.ok) return runListLimitWaitsRefusals.refuse(found.refusal);
    const { projects } = found;
    return {
      ok: true,
      result: await readLimitWaits(
        deps.runLists.store,
        {
          ...window,
          ...(projects.scope === null ? {} : { codebaseId: projects.scope.id }),
          limit: input.limit ?? RUN_LIST_LIMIT.default,
        },
        projects.of
      ),
    };
  },
});

/** The limit-wait list operation; an entry on the operator table. */
export const runListLimitWaitsOperationEntries = { runListLimitWaits } as const;
