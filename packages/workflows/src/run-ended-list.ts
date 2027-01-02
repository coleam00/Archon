/**
 * The runs that ended since a time, by how they ended (the `runListEnded` operation, `archon
 * workflow runs --since`): those that failed, whichever way they did, or those that completed
 * with one named outcome. This module owns the two rules; the SQL stores state them as
 * predicates, which the store conformance suite holds to these.
 */
import { z } from 'zod';
import { readFailureReasons } from './run-failure-reason';
import { readRefusedStartStops } from './refused-start-stops';
import { refusedStartStopSchema } from './schemas/stop-facts';
import { listedProjectSchema, runFields, runFieldsSchema, type ListedProject } from './run-fields';
import type { ListedRunRow } from './run-list';
import {
  attentionDegradedSchema,
  splitAttentionRead,
  type AttentionRead,
} from './schemas/attention-degraded';
import { itemPullRequestSchema } from './schemas/item-pull-request';
import { workflowRunOutcomeSchema } from './schemas/run-status';
import { workflowItemSchema, type WorkflowRun } from './schemas/workflow-run';
import type { DashboardWorkflowRun } from './schemas/workflow-run-listing';
import type { IWorkflowStore } from './store';
import type { FailedRunMark, StopSpan } from './store/stop-marks';

type RunEnding = Pick<WorkflowRun, 'status' | 'outcome' | 'completed_outcome'>;

/**
 * Whether a run failed: its status is `failed`, or it completed and its boolean
 * `returns.outcome` said so. `outcome` holds only the boolean form, on runs of every version, so
 * this never judges a named outcome, not even one called `failed`. An older binary may have
 * written `outcome` on a run that did not complete, which says nothing.
 */
export function runSaysFailed(run: Pick<RunEnding, 'status' | 'outcome'>): boolean {
  return run.status === 'failed' || (run.status === 'completed' && run.outcome === 'failed');
}

/** A run's latest start: when it began or was last resumed. */
const lastStart = (run: WorkflowRun): number =>
  Math.max(run.started_at.getTime(), run.active_phase_started_at?.getTime() ?? -Infinity);

/**
 * When a run ended, however long ago it started: how old it is for the old-run sweep
 * (`runDeleteOld`) and run-file retention, and what the ended-run list's window is about. Every
 * terminal write records `completed_at` and a resume clears it, so an ended run's `completed_at`
 * is never before its latest start; a run with none (one that has not ended, or an older
 * writer's) is measured from its latest start. The database store states the same rule in SQL
 * (`runEndedAt` in `@archon/core`); the store conformance case 'cleanup ages %s runs by when
 * they ended, and older writers by their latest start' holds the two together.
 */
export const endedAt = (run: WorkflowRun): number => run.completed_at?.getTime() ?? lastStart(run);

/** The named outcome a run completed with; null for a boolean one, for none, or if not completed. */
export function namedOutcomeOf(run: RunEnding): string | null {
  return run.status === 'completed' && run.outcome === null ? run.completed_outcome : null;
}

/** Which ended runs a list holds: those that failed, or those with one named outcome. */
const runEndingSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('failed') }),
  z.object({ kind: z.literal('named'), outcome: z.string() }),
]);

/** What `IEndedRunStore.listEndedRuns` reads. */
export interface EndedRunsQuery {
  since: Date;
  /** Only those that ended at or before it; absent, however late. */
  until?: Date;
  /** One project's runs; absent, the whole install's. */
  codebaseId?: string;
  limit: number;
  ending: z.infer<typeof runEndingSchema>;
}

const namedOutcomeCountSchema = z.object({ outcome: z.string(), runs: z.number().int() });

/** What `IEndedRunStore.listEndedRuns` returns. */
export interface EndedRuns {
  runs: AttentionRead<DashboardWorkflowRun & Pick<ListedRunRow, 'item_pull_request'>>[];
  total: number;
  namedOutcomes: z.infer<typeof namedOutcomeCountSchema>[];
}

/** The store read behind the list of ended runs. */
export interface IEndedRunStore {
  /**
   * The runs that ended at or after `since`, and at or before `until` when given (when a run
   * ended is `completed_at`, else its latest start) the way `ending` names: `failed` is
   * `runSaysFailed`, `named` is `namedOutcomeOf`.
   * Newest end first, then by id. `total` counts every match past `limit`, unreadable rows
   * included, and `namedOutcomes` the runs of each named outcome in the same window and scope.
   */
  listEndedRuns(query: EndedRunsQuery): Promise<EndedRuns>;
  /** The runs that failed (`runSaysFailed`) in any of `spans`, sub-runs included, each once. */
  listFailedRunMarks(spans: readonly StopSpan[]): Promise<FailedRunMark[]>;
}

export const endedRunSchema = runFieldsSchema
  .extend({
    /** The run's project; null for a run in no registered one. */
    project: listedProjectSchema.nullable(),
    /** The item the run is on; a sub-run is on none of its own. */
    item: workflowItemSchema
      .pick({ key: true })
      .extend({ title: z.string().nullable(), pullRequest: itemPullRequestSchema })
      .nullable(),
    /** The run this one is a sub-run of; both are listed when both failed. */
    parentRunId: z.string().nullable(),
    /** Why it failed, in the list of failed runs only; empty when the run recorded no reason. */
    reason: z.array(z.string()).optional(),
  })
  .meta({ id: 'EndedRun' });
export type EndedRun = z.infer<typeof endedRunSchema>;

/**
 * `runs` is the newest `limit` of the `total` that match. `namedOutcomes` counts, for either
 * list, the runs in the same window and scope that completed with each named outcome: the list
 * of failed runs does not judge them. `degraded` holds the listed rows that could not be read,
 * which `total` counts. `note` says what a list by name leaves out, when the name is also a
 * boolean outcome's (`booleanOutcomeNote`).
 */
export const endedRunListSchema = z.object({
  since: z.string().datetime(),
  /** The end of the window, when one was asked for. */
  until: z.string().datetime().optional(),
  ending: runEndingSchema,
  runs: z.array(endedRunSchema),
  total: z.number().int(),
  /**
   * In the list of failed runs: the newest `limit` starts refused in the window, those retried,
   * withdrawn or replaced since too, and how many there are. `runs` and `total` leave them out.
   */
  refusedStarts: z.array(refusedStartStopSchema).optional(),
  refusedTotal: z.number().int().optional(),
  namedOutcomes: z.array(namedOutcomeCountSchema),
  degraded: z.array(attentionDegradedSchema),
  note: z.string().optional(),
});
export type EndedRunList = z.infer<typeof endedRunListSchema>;

/**
 * What the list of runs with the named outcome `failed` or `succeeded` must say: a reader who
 * means the boolean outcome of that name would take its count for theirs. Undefined for any
 * other list.
 */
function booleanOutcomeNote(ending: EndedRunsQuery['ending']): string | undefined {
  if (ending.kind !== 'named' || !workflowRunOutcomeSchema.safeParse(ending.outcome).success)
    return undefined;
  return (
    `Only runs whose workflow names an outcome '${ending.outcome}' itself are listed. Runs that ` +
    `completed with the boolean outcome '${ending.outcome}' are not included. To list the runs ` +
    'that failed, ask with failed: true (on the CLI: --failed) in place of outcome.'
  );
}

/** What `readEndedRuns` reads. */
export type EndedRunListStore = Pick<
  IWorkflowStore,
  'listEndedRuns' | 'listEventsForRuns' | 'listRefusedStartMarks' | 'readStartRecords'
>;

/** Later than any refusal: a window with no end. */
const NO_END = new Date('9999-12-31T00:00:00Z');

/** The starts refused in the window of `query`, newest first. */
async function refusedStarts(
  store: EndedRunListStore,
  { since, until = NO_END, codebaseId, limit }: EndedRunsQuery
): Promise<Pick<EndedRunList, 'refusedStarts' | 'refusedTotal'>> {
  const marks = await store.listRefusedStartMarks([
    { from: since, to: until, ...(codebaseId === undefined ? {} : { codebaseId }) },
  ]);
  const newest = [...marks].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, limit);
  return {
    refusedStarts: await readRefusedStartStops(store, newest),
    refusedTotal: marks.length,
  };
}

/**
 * The runs that ended as `query` asks, each in the project `projectOf` its codebase, with why each
 * failed when it asks for the failed ones.
 */
export async function readEndedRuns(
  store: EndedRunListStore,
  query: EndedRunsQuery,
  projectOf: (codebaseId: string | null) => ListedProject | null
): Promise<EndedRunList> {
  const { runs, total, namedOutcomes } = await store.listEndedRuns(query);
  const { values, degraded } = splitAttentionRead(runs);
  const reasons =
    query.ending.kind === 'failed' ? await readFailureReasons(store, values) : undefined;
  const refused = query.ending.kind === 'failed' ? await refusedStarts(store, query) : {};
  const note = booleanOutcomeNote(query.ending);
  return {
    since: query.since.toISOString(),
    ...(query.until === undefined ? {} : { until: query.until.toISOString() }),
    ending: query.ending,
    runs: values.map(run => ({
      ...runFields(run),
      project: projectOf(run.codebase_id),
      item:
        run.item_key === null
          ? null
          : { key: run.item_key, title: run.item_title, pullRequest: run.item_pull_request },
      parentRunId: run.parent_run_id,
      ...(reasons === undefined ? {} : { reason: reasons.get(run.id) ?? [] }),
    })),
    total,
    ...refused,
    namedOutcomes,
    degraded,
    ...(note === undefined ? {} : { note }),
  };
}
