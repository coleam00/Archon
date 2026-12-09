import type { WorkflowHost } from '@archon/core/workflows/host-store';
import type { HeldStart } from '@archon/workflows/resource-start-store';
import { describeHolds, type Hold, type Holds } from '@archon/workflows/schemas/hold';

/** A start a hold keeps: a trigger's or queued start, or a waiting hand start. */
export type StatusHeldStart =
  | HeldStart
  | { kind: 'run'; runId: string; workflow: string; holds: Hold[] };

/**
 * The holds and allows set, and the starts they keep now, none while no hold is set. Trigger
 * and queued starts are listed install-wide, each placed by its own checkout or launch. A hand
 * start is a pending top-level run in scope that nothing admitted; it waits in its own process
 * until no hold keeps it.
 */
export async function readHeldStarts(
  host: WorkflowHost,
  codebaseId: string | undefined
): Promise<{ holds: Holds; heldStarts: StatusHeldStart[] }> {
  const { store } = host.deps;
  const holds = await store.listHolds();
  if (holds.holds.length === 0) return { holds, heldStarts: [] };
  const handStarts: StatusHeldStart[] = [];
  for (const run of await listAllPendingRuns(host, codebaseId)) {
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
 * Every pending run in scope, from one read the limit did not cut: the list is newest
 * first, so a cut would drop the oldest held start.
 */
async function listAllPendingRuns(host: WorkflowHost, codebaseId: string | undefined) {
  for (let limit = 200; ; limit *= 2) {
    const { runs } = await host.deps.store.listWorkflowRuns({
      status: ['pending'],
      limit,
      ...(codebaseId ? { codebaseId } : {}),
    });
    if (runs.length < limit) return runs;
  }
}

export function heldStartLine(start: StatusHeldStart): string {
  const by = `; held by ${describeHolds(start.holds)}`;
  switch (start.kind) {
    case 'trigger':
      return `  ${start.workflow ?? '(binding unreadable)'}  receipt ${start.receiptId} binding ${start.bindingId}${start.itemKey === null ? '' : ` on ${start.itemKey}`}, received ${start.receivedAt}${by}`;
    case 'queued':
      return `  ${start.workflow ?? '(launch unreadable)'}  queued request ${start.requestId} on ${start.resource}, queued ${start.queuedAt}${by}`;
    case 'run':
      return `  ${start.workflow}  run ${start.runId}, waiting in the process that started it${by}`;
  }
}
