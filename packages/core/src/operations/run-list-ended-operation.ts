/**
 * Listing the runs that ended since a time (`archon workflow runs --since`): the implementation
 * of its declaration in `./operator-declarations`; the operator table holds it. The caller says
 * which: the runs that failed, whichever way (`runSaysFailed`), each with why, or those that
 * completed with one named outcome. The starts refused in that time are listed beside the failed
 * runs. Only the workflow that declares a named outcome knows what it
 * means, so the list of failed runs never judges one: it counts them beside it.
 */
import { MetricsQueryError, resolveMetricsWindow } from '@archon/workflows/metrics';
import {
  type EndedRunListStore,
  endedRunListSchema,
  readEndedRuns,
} from '@archon/workflows/run-ended-list';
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

const runListEndedRefusals = refusalSet({
  name: 'RunListEndedRefusal',
  schema: z.discriminatedUnion('code', [
    unknownProjectRefusalSchema,
    projectAmbiguousRefusalSchema,
    inputInvalidRefusalSchema,
  ]),
  byCode: { ...projectTargetRefusals },
});

const window = {
  since: z
    .string()
    .min(1)
    .describe(
      'The runs that ended at or after this time, whenever they started: a duration back from now such as 40m, 24h, 7d or 2w, or an ISO date or time'
    ),
  until: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Only those that ended at or before this ISO date or time; a duration in since then counts back from it'
    ),
  ...listScopeInput,
  limit: z
    .number()
    .int()
    .min(1)
    .max(RUN_LIST_LIMIT.max)
    .optional()
    .describe(
      `How many runs to list, newest end first (default ${String(RUN_LIST_LIMIT.default)}); total counts every match`
    ),
};

const runListEndedInputSchema = z
  .union(
    [
      z.strictObject({
        ...window,
        failed: z
          .literal(true)
          .describe(
            'The runs that failed: status failed, or completed with the boolean outcome failed; refusedStarts lists the starts refused in the same time beside them'
          ),
      }),
      z.strictObject({
        ...window,
        outcome: z
          .string()
          .min(1)
          .describe(
            'The runs that completed with this named outcome, one their workflow declares; never the boolean succeeded or failed'
          ),
      }),
    ],
    {
      error:
        'Name which runs: failed: true for those that failed, or outcome for those that completed with that named outcome, not both.',
    }
  )
  .refine(input => !(input.project !== undefined && input.all === true), {
    message: 'Use project or all, not both',
  });

/** Anyone may read which runs ended, and why the failed ones did. */
const runListEnded = operationOver<{
  runLists: { store: EndedRunListStore };
  runTargets: Pick<RunTargetDeps['runTargets'], 'codebases'>;
}>()(operatorDeclarations.runListEnded, {
  input: runListEndedInputSchema,
  result: endedRunListSchema,
  refusals: {
    set: runListEndedRefusals,
    codes: ['unknown_project', 'project_ambiguous', 'input_invalid'],
  },
  run: async (deps, input) => {
    let window: { since: Date; until: Date };
    try {
      window = resolveMetricsWindow(input);
    } catch (error) {
      if (!(error instanceof MetricsQueryError)) throw error;
      return runListEndedRefusals.refuse({ code: 'input_invalid', message: error.message });
    }
    const found = await readListedProjects(deps.runTargets.codebases, input.project);
    if (!found.ok) return runListEndedRefusals.refuse(found.refusal);
    const { projects } = found;
    return {
      ok: true,
      result: await readEndedRuns(
        deps.runLists.store,
        {
          since: window.since,
          ...(input.until === undefined ? {} : { until: window.until }),
          ...(projects.scope === null ? {} : { codebaseId: projects.scope.id }),
          limit: input.limit ?? RUN_LIST_LIMIT.default,
          ending:
            'failed' in input ? { kind: 'failed' } : { kind: 'named', outcome: input.outcome },
        },
        projects.of
      ),
    };
  },
});

/** The ended-run list operation; an entry on the operator table. */
export const runListEndedOperationEntries = { runListEnded } as const;
