/**
 * A run as a list of runs shows it (`runList`, `archon workflow runs`): the one owner of that
 * shape and its names. A read of one run extends it. It is built field by field from the stored
 * row and never spreads it: the row's own names, its `metadata`, and user and conversation ids
 * never enter it.
 */
import { z } from 'zod';
import {
  listedProjectSchema,
  runFields,
  runFieldsSchema,
  runRowSpend,
  runRowSpendSchema,
  type ListedProject,
} from './run-fields';
import type { ListedRunRow } from './run-list';
import { itemPullRequestSchema } from './schemas/item-pull-request';
import { operatorPause, operatorPauseSchema } from './schemas/operator-pause';
import { runStopRequest, runStopRequestSchema } from './schemas/run-stop-request';
import { startOriginWithText, startOriginWithTextSchema } from './schemas/start-origin-text';
import {
  runOwnerObservationSchema,
  type RunOwnerObservation,
} from './schemas/workflow-run-listing';

export const runSummarySchema = runFieldsSchema
  .extend({
    /** The run's project; null for a run in no registered one. */
    project: listedProjectSchema.nullable(),
    /** The item the run is on, `project` its project's key; a sub-run is on none of its own. */
    item: z
      .object({
        project: z.string(),
        key: z.string(),
        title: z.string().nullable(),
        pullRequest: itemPullRequestSchema,
      })
      .nullable(),
    /** The run this one is a sub-run of. */
    parentRunId: z.string().nullable(),
    lastActivityAt: z.string().datetime().nullable(),
    activeNodes: z.array(z.string()),
    /** The active nodes waiting for a slot under their provider's concurrency cap. */
    queuedNodes: z.array(z.object({ nodeId: z.string(), provider: z.string() })),
    /** Why a binding started the run, `text` the same in words; null for a run none started. */
    origin: startOriginWithTextSchema.nullable(),
    /** What the run is about: the first line of its message, or, without one, why it started. */
    subject: z.string().nullable(),
    /** Whether the process executing the run answers; null when the run needs none now. */
    owner: runOwnerObservationSchema.nullable(),
    spend: runRowSpendSchema,
    /** An operator's pause, requested or in effect; null otherwise. */
    operatorPause: operatorPauseSchema.nullable(),
    /** Set while an unfinished run was asked to stop. */
    stopRequested: runStopRequestSchema.nullable(),
  })
  .meta({ id: 'RunSummary' });
export type RunSummary = z.infer<typeof runSummarySchema>;

export function runSummary(
  run: ListedRunRow,
  { project, owner }: { project: ListedProject | null; owner: RunOwnerObservation | null }
): RunSummary {
  const origin = run.start_origin === null ? null : startOriginWithText(run.start_origin);
  const message = run.user_message.trim().split('\n', 1)[0]?.trim() ?? '';
  return {
    ...runFields(run),
    project,
    item:
      run.item_key === null || run.item_project_key === null
        ? null
        : {
            project: run.item_project_key,
            key: run.item_key,
            title: run.item_title,
            pullRequest: run.item_pull_request,
          },
    parentRunId: run.parent_run_id,
    lastActivityAt: run.last_activity_at?.toISOString() ?? null,
    activeNodes: run.active_nodes,
    queuedNodes: run.queued_nodes.map(({ node_id, provider }) => ({ nodeId: node_id, provider })),
    origin,
    subject: message === '' ? (origin?.text ?? null) : message,
    owner,
    spend: runRowSpend(run),
    operatorPause: operatorPause(run),
    stopRequested: runStopRequest(run) ?? null,
  };
}
