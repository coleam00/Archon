import { z } from 'zod';
import { runStartOriginSchema } from './resource-start';
import { workflowRunSchema, workflowRunStatusSchema, type WorkflowRunStatus } from './workflow-run';

/**
 * What the serving process observes about a running run's execution owner, by the rule
 * `workflow wait` uses for `owner_lost`. `reachable`: an owner answers. `unreachable`: the
 * recorded owner is on this host and user and no endpoint answers on two reads.
 * `unknown`: this process cannot tell (another host or user, no recorded owner, or no
 * answer in time). Observed per read and never persisted; it never changes the status.
 */
export const runOwnerObservationSchema = z.enum(['reachable', 'unreachable', 'unknown']);

export type RunOwnerObservation = z.infer<typeof runOwnerObservationSchema>;

// ---------------------------------------------------------------------------
// DashboardWorkflowRun
// ---------------------------------------------------------------------------

export const dashboardWorkflowRunSchema = workflowRunSchema.extend({
  codebase_name: z.string().nullable(),
  /**
   * The item this run is on, as its key reads in that item's project (`owner/repo#123`
   * for a forge item; the engine never parses it). Null for a run on none. Joined from
   * the item the run's stored `item_id` names, so a `workflow:` sub-run, which carries
   * no `item_id` of its own, reads as none here too.
   */
  item_key: z.string().nullable(),
  /**
   * What that item is called, as whoever knows it recorded it (`archon item title-set`).
   * Null for a run on no item and for an item nobody titled. Shown as recorded: the
   * engine never derives it from the key or reads a forge for it.
   */
  item_title: z.string().nullable(),
  platform_type: z.string().nullable(),
  worker_platform_id: z.string().nullable(),
  parent_platform_id: z.string().nullable(),
  active_nodes: z.array(z.string().min(1)),
  /**
   * The active nodes whose provider attempt is waiting for a slot under that provider's
   * concurrency cap, by their `provider_slot_wait` events. A queued node is in `active_nodes`
   * too: it started, and has not reached its provider yet.
   */
  queued_nodes: z.array(z.object({ node_id: z.string().min(1), provider: z.string().min(1) })),
});

export type DashboardWorkflowRun = z.infer<typeof dashboardWorkflowRunSchema>;

/**
 * A run as the dashboard list (`listWorkflowRuns`) serves it: a dashboard row and, for a run a
 * binding started, why it started. Only this list reads start receipts; the attention rows,
 * which route notices and count the queue, do not.
 */
export const listedWorkflowRunSchema = dashboardWorkflowRunSchema.extend({
  /**
   * Why a binding started the run (see `runStartOriginSchema`). Null for a run no binding
   * started. Read from the run's start receipt for display, where the run has no message.
   */
  start_origin: runStartOriginSchema.nullable(),
});

export type ListedWorkflowRun = z.infer<typeof listedWorkflowRunSchema>;

/**
 * A run's active nodes as status text names them: a queued node says which provider's slot it
 * waits for, so it never reads as running. Every text surface that lists active nodes uses it.
 */
export function activeNodeLabels(
  run: Pick<DashboardWorkflowRun, 'active_nodes' | 'queued_nodes'>
): string[] {
  const queued = new Map(run.queued_nodes.map(node => [node.node_id, node.provider]));
  return run.active_nodes.map(nodeId => {
    const provider = queued.get(nodeId);
    return provider === undefined ? nodeId : `${nodeId} (waiting for a ${provider} slot)`;
  });
}

// ---------------------------------------------------------------------------
// ListDashboardRunsOptions
// ---------------------------------------------------------------------------

export const listDashboardRunsOptionsSchema = z.object({
  status: z
    .union([workflowRunStatusSchema, z.tuple([workflowRunStatusSchema], workflowRunStatusSchema)])
    .optional(),
  codebaseId: z.string().optional(),
  parentRunIds: z.array(z.string()).optional(),
  excludeLeafStatuses: z.array(workflowRunStatusSchema).optional(),
  /**
   * Text the workflow name, message, project name, item key or item title contains, or the run
   * id starts with. Every character is literal, and the case of ASCII letters is ignored:
   * SQLite folds no others, so no store does.
   */
  search: z.string().optional(),
  /** Runs whose `started_at` is at or after this time. SQLite records it to the second. */
  after: z.date().optional(),
  /** Runs whose `started_at` is before this time. */
  before: z.date().optional(),
  /**
   * Runs that ended at or after this time, by the rule the ended-run list uses. A run that has
   * not ended never matches. SQLite records it to the second.
   */
  endedAfter: z.date().optional(),
  limit: z.number().optional(),
  offset: z.number().optional(),
});

export type ListDashboardRunsOptions = z.infer<typeof listDashboardRunsOptionsSchema>;

// ---------------------------------------------------------------------------
// DashboardRunsResult
// ---------------------------------------------------------------------------

/** How many runs a list's scope has in each status, and in all. */
export const runCountsSchema = z.object({
  all: z.number(),
  ...(Object.fromEntries(
    workflowRunStatusSchema.options.map(status => [status, z.number()])
  ) as Record<WorkflowRunStatus, z.ZodNumber>),
});
export type RunCounts = z.infer<typeof runCountsSchema>;

/** The counts of no runs, for a store to add to. */
export function noRunCounts(): RunCounts {
  return {
    all: 0,
    ...(Object.fromEntries(workflowRunStatusSchema.options.map(status => [status, 0])) as Record<
      WorkflowRunStatus,
      number
    >),
  };
}

export const dashboardRunsResultSchema = z.object({
  runs: z.array(listedWorkflowRunSchema),
  total: z.number(),
  counts: runCountsSchema,
});

export type DashboardRunsResult = z.infer<typeof dashboardRunsResultSchema>;
