/**
 * Which runs of the install are live, and which starts a hold keeps: the one reading of "is
 * anything running" that `archon update`, `archon home restore` and the CLI's status and
 * attention reads share.
 */
import type { IWorkflowStore } from '@archon/workflows/store';
import type { HeldStart } from '@archon/workflows/resource-start-store';
import type { Hold, Holds } from '@archon/workflows/schemas/hold';
import type { WorkflowRunStatus } from '@archon/workflows/schemas/run-status';
import type { DashboardRunsResult } from '@archon/workflows/schemas/workflow-run-listing';

/** A start a hold keeps: a trigger's or queued start, or a waiting hand start. */
export type StatusHeldStart =
  | HeldStart
  | { kind: 'run'; runId: string; workflow: string; holds: Hold[] };

/**
 * The store reads held starts and live runs take. A `WorkflowHost` carries them; so does a
 * bare store, which `archon update` reads before it may open an execution host.
 */
export interface HeldStartsReader {
  deps: {
    store: Pick<
      IWorkflowStore,
      | 'listHolds'
      | 'listWorkflowRuns'
      | 'getResourceStartRequest'
      | 'holdsKeeping'
      | 'listHeldStarts'
    >;
  };
}

/**
 * The holds and allows set, and the starts they keep now, none while no hold is set. Trigger
 * and queued starts are listed install-wide, each placed by its own checkout or launch. A hand
 * start is a pending top-level run in scope that nothing admitted; it waits in its own process
 * until no hold keeps it.
 */
export async function readHeldStarts(
  host: HeldStartsReader,
  codebaseId: string | undefined
): Promise<{ holds: Holds; heldStarts: StatusHeldStart[] }> {
  const { store } = host.deps;
  const holds = await store.listHolds();
  if (holds.holds.length === 0) return { holds, heldStarts: [] };
  const handStarts: StatusHeldStart[] = [];
  for (const run of await listAllRuns(host, ['pending'], codebaseId)) {
    if (run.parent_run_id || (await store.getResourceStartRequest(run.id))) continue;
    const keeping = await store.holdsKeeping({
      codebaseId: run.codebase_id,
      itemId: run.item_id,
    });
    if (keeping.length > 0)
      handStarts.push({ kind: 'run', runId: run.id, workflow: run.workflow_name, holds: keeping });
  }
  const starts = (await store.listHeldStarts()).filter(start => start.holds.length > 0);
  return { holds, heldStarts: [...starts, ...handStarts] };
}

/**
 * Every run in scope with one of `status`, from one read the limit did not cut: the list is
 * newest first, so a cut would drop the oldest.
 */
async function listAllRuns(
  host: HeldStartsReader,
  status: [WorkflowRunStatus, ...WorkflowRunStatus[]],
  codebaseId?: string
): Promise<DashboardRunsResult['runs']> {
  for (let limit = 200; ; limit *= 2) {
    const { runs } = await host.deps.store.listWorkflowRuns({
      status,
      limit,
      ...(codebaseId ? { codebaseId } : {}),
    });
    if (runs.length < limit) return runs;
  }
}

/**
 * The install's runs that go on with no one answering: running, and pending ones about to
 * start. A start a hold keeps is not live, as it starts only after the withdrawal: a waiting hand
 * start, and a queued start, whose request id is its run's id. Paused runs are counted apart:
 * they go on only when answered.
 */
export async function listLiveRuns(
  host: HeldStartsReader
): Promise<{ live: string[]; paused: number }> {
  const { heldStarts } = await readHeldStarts(host, undefined);
  const held = new Set(
    heldStarts.flatMap(start =>
      start.kind === 'run' ? [start.runId] : start.kind === 'queued' ? [start.requestId] : []
    )
  );
  const active = await listAllRuns(host, ['running', 'pending']);
  const paused = await listAllRuns(host, ['paused']);
  return { live: active.map(run => run.id).filter(id => !held.has(id)), paused: paused.length };
}
