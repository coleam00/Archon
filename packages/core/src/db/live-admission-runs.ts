/**
 * The live runs as admission reads them, and which of them belong to a resource or wait for a
 * slot of it. Admission (`resourceStartOccupancy`) and the slot read (`listResourceSlots`) both
 * ask here, so a run admission counts is a run the slot read shows.
 */
import { capacityWaiters, type CapacityWaiter } from '@archon/workflows/resource-start-store';
import type { WorkflowRunStatus } from '@archon/workflows/schemas/workflow-run';
import type { TransactionQuery } from './resource-slots';
import { normalizeMetadata } from './workflow-run-normalization';
import { occupyingRunsSql } from './workflow-run-reads';

/** A live run as admission reads it (`liveAdmissionRunsSql`). */
export interface LiveAdmissionRun {
  id: string;
  status: WorkflowRunStatus;
  /**
   * A terminal run a run hold keeps: it still occupies its slots and checkout, and holds
   * neither its item nor a place under the run limit.
   */
  held: boolean;
  workflow_name: string;
  item_id: string | null;
  parent_run_id: string | null;
  codebase_id: string | null;
  working_path: string | null;
  /** Read for a paused run only: capacity and usage-limit waits are the readers. */
  metadata: Record<string, unknown>;
  /** The resource and stored launch of its admitted start request; null without one. */
  resource_key: string | null;
  launch: unknown;
  /** The resources it holds a slot on. */
  slots: ReadonlySet<string>;
}

/**
 * Every live run, then every ended run a run hold keeps (`held`), oldest first
 * (`occupyingRunsSql`), with its admitted start request and one row per slot it holds.
 * Exported so the plan tests can explain it.
 */
export function liveAdmissionRunsSql(): string {
  return occupyingRunsSql(
    'w',
    (held, from) =>
      `SELECT w.id AS id, w.status, ${held} AS held, w.workflow_name, w.item_id, w.parent_run_id,
       w.codebase_id, w.working_path, CASE WHEN w.status = 'paused' THEN w.metadata END AS metadata,
       q.resource_key, q.launch, h.resource_key AS slot, w.started_at AS started_at
       FROM ${from}
       LEFT JOIN remote_agent_resource_start_requests q ON q.id = w.id AND q.status = 'admitted'
       LEFT JOIN remote_agent_resource_slot_holders h
         ON h.holder_kind = 'run' AND h.holder_id = CAST(w.id AS TEXT)`,
    'started_at, id'
  );
}

/** The runs `liveAdmissionRunsSql` lists. A stored launch is left unparsed for its reader. */
export async function readLiveAdmissionRuns(query: TransactionQuery): Promise<LiveAdmissionRun[]> {
  const rows = await query<
    Omit<LiveAdmissionRun, 'metadata' | 'slots' | 'held'> & {
      metadata: unknown;
      slot: string | null;
      held: boolean | number;
    }
  >(liveAdmissionRunsSql());
  const runs = new Map<string, LiveAdmissionRun & { slots: Set<string> }>();
  for (const row of rows.rows) {
    const id = String(row.id);
    let run = runs.get(id);
    if (run === undefined) {
      run = {
        id,
        status: row.status,
        held: Boolean(row.held),
        workflow_name: row.workflow_name,
        item_id: row.item_id === null ? null : String(row.item_id),
        parent_run_id: row.parent_run_id === null ? null : String(row.parent_run_id),
        codebase_id: row.codebase_id === null ? null : String(row.codebase_id),
        working_path: row.working_path,
        metadata: normalizeMetadata(row.metadata, { workflowRunId: id }),
        resource_key: row.resource_key,
        launch: row.launch,
        slots: new Set(),
      };
      runs.set(id, run);
    }
    if (row.slot !== null) run.slots.add(row.slot);
  }
  return [...runs.values()];
}

/** Whether the run holds a slot on another resource than `resource`. */
export function holdsElsewhere(run: LiveAdmissionRun, resource: string): boolean {
  return [...run.slots].some(slot => slot !== resource);
}

/**
 * Whether a live run belongs to `resource`: it holds a slot there (`holding`, its live run
 * holders), or it was admitted there and holds a slot nowhere else.
 */
export function belongsTo(
  run: LiveAdmissionRun,
  resource: string,
  holding: ReadonlySet<string>
): boolean {
  return holding.has(run.id) || (!holdsElsewhere(run, resource) && run.resource_key === resource);
}

/** The runs among `live` that wait for a slot of `resource` (`capacityWaiters`), in order. */
export function resourceWaiters(
  live: readonly LiveAdmissionRun[],
  resource: string,
  holding: ReadonlySet<string>
): CapacityWaiter[] {
  return capacityWaiters(
    live.filter(run => !holding.has(run.id) && belongsTo(run, resource, holding))
  );
}
