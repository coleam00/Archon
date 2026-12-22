/**
 * How the CLI describes one queued start: a run id whose run does not exist yet. `workflow
 * restart`, `workflow run` and `workflow get` all read it here, so they say the same. What
 * holds the resource is read from the slot now; the blocker the request recorded when it
 * queued is never refreshed, so it is only what the start queued behind.
 */
import type { ResourceStartRequestInspection } from '@archon/workflows/resource-start-store';
import type { ResourceSlotInspection } from '@archon/workflows/schemas/resource-slot';
import { TERMINAL_WORKFLOW_STATUSES } from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import { withdrawCommand } from '@archon/workflows/trigger-commands';

/** The store reads that find a queued start and what holds its resource. */
export type QueuedStartRead = 'getResourceStartRequest' | 'listResourceSlots';

export interface QueuedStart {
  request: ResourceStartRequestInspection;
  /** Null when the store lists no such slot, as for the engine's own `start:` slots. */
  slot: ResourceSlotInspection | null;
}

/** The queued start `request` with its resource's slot as admission sees it now. */
export async function readQueuedStart(
  store: Pick<IWorkflowStore, 'listResourceSlots'>,
  request: ResourceStartRequestInspection
): Promise<QueuedStart> {
  const [slot] = await store.listResourceSlots({ resources: [request.resource] });
  return { request, slot: slot ?? null };
}

const named = (id: string, workflow: string | null): string =>
  workflow === null ? id : `${id} (${workflow})`;

const isFull = (slot: ResourceSlotInspection): boolean => slot.holders.length >= slot.limit;

/** The holders of a full slot; none while the resource has room. */
function fullSlotLines({ slot }: QueuedStart): string[] {
  if (slot === null || !isFull(slot)) return [];
  return [
    `Waiting for resource '${slot.resource}': ${String(slot.holders.length)} of ${String(slot.limit)} held by`,
    ...slot.holders.map(holder => `  run ${named(holder.runId, holder.workflowName)}`),
  ];
}

/**
 * What it queued behind, unless the full slot's holders already name it: a run that holds its
 * checkout or item or fills the run limit, or a start ahead. A run can hold the checkout and a
 * slot of a resource that still has room, so only a full slot's holders count.
 */
function queuedBehindLines({ request, slot }: QueuedStart): string[] {
  const { blocker, blockerRunStatus } = request;
  if (blocker === null) return [];
  if (slot !== null && isFull(slot) && slot.holders.some(holder => holder.runId === blocker.id))
    return [];
  if (blocker.kind === 'request') return [`It queued behind queued start ${blocker.id}.`];
  if (blockerRunStatus === null || TERMINAL_WORKFLOW_STATUSES.includes(blockerRunStatus)) return [];
  return [`It queued behind run ${blocker.id}, which is ${blockerRunStatus}.`];
}

export function queuedStartLines(queued: QueuedStart): string[] {
  const { request } = queued;
  const waits = [...fullSlotLines(queued), ...queuedBehindLines(queued)];
  return [
    `Workflow run ${named(request.id, request.launch.run.workflow_name)} is queued and has not started.`,
    ...(waits.length > 0
      ? waits
      : [
          `What it queued behind no longer holds it; the next drain of host ${request.hostId} decides it again.`,
        ]),
    `Withdraw it: ${withdrawCommand(request.id)}`,
  ];
}

/** The queued start as `workflow get --json` prints it. */
export function queuedStartJson({ request, slot }: QueuedStart) {
  return {
    id: request.id,
    status: 'queued' as const,
    workflow_name: request.launch.run.workflow_name,
    codebase_id: request.launch.run.codebase_id,
    host_id: request.hostId,
    resource: request.resource,
    slot:
      slot === null
        ? null
        : {
            limit: slot.limit,
            source: slot.source,
            holders: slot.holders.map(holder => ({
              run_id: holder.runId,
              workflow_name: holder.workflowName,
            })),
          },
    blocker:
      request.blocker === null
        ? null
        : { ...request.blocker, run_status: request.blockerRunStatus },
  };
}
