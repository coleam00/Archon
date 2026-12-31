/**
 * Listing the install's runs (`archon workflow runs`): the implementation of its declaration in
 * `./operator-declarations`; the operator table holds it. Each run is a `RunSummary`
 * (`@archon/workflows/run-summary`), newest start first, a page at a time. It says what a run is
 * and where it stands, not what it needs: that is `attentionFeed`, whose queue this never builds.
 */
import { observeRunOwners } from '@archon/workflows/owner-observation';
import {
  isAfterPosition,
  RunListCursorError,
  type ListedRunRead,
  type RunListQuery,
  type RunPosition,
} from '@archon/workflows/run-list';
import { listedProjectSchema } from '@archon/workflows/run-fields';
import { runSummary, runSummarySchema } from '@archon/workflows/run-summary';
import {
  attentionDegradedSchema,
  splitAttentionRead,
} from '@archon/workflows/schemas/attention-degraded';
import {
  LIVE_WORKFLOW_STATUSES,
  workflowRunStatusSchema,
  type WorkflowRunStatus,
} from '@archon/workflows/schemas/workflow-run';
import { runCountsSchema, type RunCounts } from '@archon/workflows/schemas/workflow-run-listing';
import type { IWorkflowStore } from '@archon/workflows/store';
import { z } from 'zod';
import { observeRunOwner } from '../services/run-attention-watch';
import { readListedProjects } from './listed-projects';
import { openRuns, type OpenRunStore } from './open-work';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import {
  projectAmbiguousRefusalSchema,
  projectTargetRefusals,
  unknownProjectRefusalSchema,
  type RunTargetDeps,
} from './run-target';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 500;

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
    project: z
      .string()
      .min(1)
      .optional()
      .describe('One project, by id, name or key; without it, the whole install'),
    all: z.literal(true).optional().describe('The whole install'),
    status: z
      .array(workflowRunStatusSchema)
      .min(1)
      .optional()
      .describe(
        `Only the runs in one of these statuses; without it, every status. A run that has not ended is ${LIVE_WORKFLOW_STATUSES.join(', ')}`
      ),
    open: z
      .literal(true)
      .optional()
      .describe(
        'Only the failed runs nobody took over: no other run adopted or superseded them, and their item was not ended'
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_LIMIT, {
        error: `At most ${String(MAX_LIMIT)} runs a page: pass next of one page as after to read the following one`,
      })
      .optional()
      .describe(
        `How many runs to list, newest start first (default ${String(DEFAULT_LIMIT)}, at most ${String(MAX_LIMIT)}); total counts every match`
      ),
    after: z
      .string()
      .min(1)
      .optional()
      .describe('next of the page before, with the same project, status and open'),
  })
  .refine(input => !(input.project !== undefined && input.all === true), {
    message: 'Use project or all, not both',
  })
  .refine(input => !(input.open === true && input.status !== undefined), {
    message: 'Use open or status, not both: open runs are failed ones',
  });

export const runListSchema = z.object({
  /** The project listed; null for the whole install. */
  project: listedProjectSchema.nullable(),
  /** The page, newest start first. */
  runs: z.array(runSummarySchema),
  /** How many runs match past the page, those that could not be read included. */
  total: z.number().int(),
  /** Every run of the listed project or install by status, whatever `status` or `open` asked. */
  counts: runCountsSchema,
  /** Pass as `after` for the following page; null at the end. */
  next: z.string().nullable(),
  /** The runs of this page that could not be read. */
  degraded: z.array(attentionDegradedSchema),
});
export type RunList = z.infer<typeof runListSchema>;

/** The `open` runs after a place, and how many there are in all. */
async function readOpenPage(
  store: OpenRunStore & Pick<IWorkflowStore, 'listRuns'>,
  scope: { codebaseId?: string },
  { after, limit }: { after?: RunPosition; limit: number }
): Promise<{ total: number; page: ListedRunRead[] }> {
  let total = 0;
  const ids: string[] = [];
  // To the end, past the page: an item's end decides whether each candidate counts.
  for await (const position of openRuns(store, scope)) {
    total++;
    if (ids.length < limit && (after === undefined || isAfterPosition(position, after)))
      ids.push(position.id);
  }
  return { total, page: await store.listRuns({ ids }) };
}

const totalOf = (counts: RunCounts, statuses: readonly WorkflowRunStatus[] | undefined): number =>
  statuses === undefined
    ? counts.all
    : [...new Set(statuses)].reduce((sum, status) => sum + counts[status], 0);

/** A place as `next` carries it. It names a run everyone may list, so it is not signed. */
const positionSchema = z.strictObject({ startedAt: z.string(), id: z.string() });
const encodePosition = (position: RunPosition): string =>
  Buffer.from(JSON.stringify(position)).toString('base64url');
function decodePosition(text: string): RunPosition {
  try {
    return positionSchema.parse(JSON.parse(Buffer.from(text, 'base64url').toString('utf8')));
  } catch (cause) {
    throw new RunListCursorError({ cause });
  }
}

/** Anyone may list the runs. */
const runList = operationOver<{
  runLists: {
    store: OpenRunStore &
      Pick<IWorkflowStore, 'listRuns' | 'countRuns' | 'getWorkflowRun' | 'findChildRuns'>;
  };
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
    const { projects } = found;
    const scope = projects.scope === null ? {} : { codebaseId: projects.scope.id };
    const limit = input.limit ?? DEFAULT_LIMIT;
    let counts: RunCounts;
    let read: { total?: number; page: ListedRunRead[] };
    try {
      // One more than asked says whether a page follows.
      const asked: Extract<RunListQuery, { limit: number }> = {
        ...scope,
        ...(input.after === undefined ? {} : { after: decodePosition(input.after) }),
        limit: limit + 1,
      };
      [counts, read] = await Promise.all([
        store.countRuns(scope),
        input.open === true
          ? readOpenPage(store, scope, asked)
          : store.listRuns({ ...asked, statuses: input.status }).then(page => ({ page })),
      ]);
    } catch (error) {
      if (!(error instanceof RunListCursorError)) throw error;
      return runListRefusals.refuse({
        code: 'input_invalid',
        message: 'after: not a next this list returned; leave it out to start from the newest run',
      });
    }
    const page = read.page.slice(0, limit);
    const last = page.at(-1);
    const { values, degraded } = splitAttentionRead(page.map(({ run }) => run));
    const owners = await observeRunOwners({ observe: run => observeRunOwner(store, run) }, values);
    return {
      ok: true,
      result: {
        project: projects.scope,
        runs: values.map((run, index) =>
          runSummary(run, { project: projects.of(run.codebase_id), owner: owners[index] ?? null })
        ),
        total: read.total ?? totalOf(counts, input.status),
        counts,
        next: last !== undefined && read.page.length > limit ? encodePosition(last.position) : null,
        degraded,
      },
    };
  },
});

/** The run list operation; an entry on the operator table. */
export const runListOperationEntries = { runList } as const;
