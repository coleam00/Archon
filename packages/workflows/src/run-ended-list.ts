/**
 * The runs that ended since a time, by how they ended (the `runListEnded` operation, `archon
 * workflow runs --since`): those that failed, whichever way they did, or those that completed
 * with one named outcome. This module owns the two rules; the SQL stores state them as
 * predicates, which the store conformance suite holds to these.
 */
import { z } from 'zod';
import { runFailureReason } from './run-failure-reason';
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
   * The runs that ended at or after `since` (when a run ended is `completed_at`, else its latest
   * start) the way `ending` names: `failed` is `runSaysFailed`, `named` is `namedOutcomeOf`.
   * Newest end first, then by id. `total` counts every match past `limit`, unreadable rows
   * included, and `namedOutcomes` the runs of each named outcome in the same window and scope.
   */
  listEndedRuns(query: EndedRunsQuery): Promise<EndedRuns>;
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
  ending: runEndingSchema,
  runs: z.array(endedRunSchema),
  total: z.number().int(),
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

/**
 * The runs that ended as `query` asks, each in the project `projectOf` its codebase, with why each
 * failed when it asks for the failed ones.
 */
export async function readEndedRuns(
  store: IEndedRunStore & Pick<IWorkflowStore, 'listEventsForRuns'>,
  query: EndedRunsQuery,
  projectOf: (codebaseId: string | null) => ListedProject | null
): Promise<EndedRunList> {
  const { runs, total, namedOutcomes } = await store.listEndedRuns(query);
  const { values, degraded } = splitAttentionRead(runs);
  const events =
    query.ending.kind === 'failed' && values.length > 0
      ? await store.listEventsForRuns(
          values.map(run => run.id),
          ['workflow_failed', 'workflow_completed']
        )
      : undefined;
  const note = booleanOutcomeNote(query.ending);
  return {
    since: query.since.toISOString(),
    ending: query.ending,
    runs: values.map(run => ({
      ...runFields(run),
      project: projectOf(run.codebase_id),
      item:
        run.item_key === null
          ? null
          : { key: run.item_key, title: run.item_title, pullRequest: run.item_pull_request },
      parentRunId: run.parent_run_id,
      ...(events === undefined ? {} : { reason: runFailureReason(run, events.get(run.id) ?? []) }),
    })),
    total,
    namedOutcomes,
    degraded,
    ...(note === undefined ? {} : { note }),
  };
}
