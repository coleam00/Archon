/**
 * The queued starts a host's drain sends back to preparation instead of admitting: those whose
 * trigger file changed, and those a process on a replaced engine cannot load. The binding is
 * pending again, and the drain's own preparation, which follows, decides what becomes of it.
 */
import { createLogger } from '@archon/paths';
import type { QueuedResourceStartInspection } from '@archon/workflows/resource-start-store';
import {
  type PreparedWorkflowLaunch,
  readResourceStartOrigin,
  readResourceStartReceiptId,
} from '@archon/workflows/schemas/resource-start';
import type { WorkflowHost } from './host-store';
import { releaseQueuedLaunchSource } from './queued-launch-source';
import type { ResourceStartDrainFailure } from './resource-start-drain-error';
import type { StartFiles } from './trigger-files';
import { queuedBinding, type QueuedBinding } from './waiting-start';

const log = createLogger('resource-start-host');

/**
 * Send each queued request whose trigger file was removed or no longer matches its recorded
 * revision (`queuedBinding`) back to preparation before any is admitted: the request leaves its
 * queue and its binding is pending again, in one write. The pass's own preparation then
 * rebuilds, refuses or holds it; this is never the place an intent is replaced or a start
 * refused. A request whose binding does not read goes back too: its file cannot be checked, so
 * it is never admitted, and the pass's preparation reports it. One that cannot go back is
 * reported here, and its resource is added to `failed`, which the pass does not drain. Returns
 * the requests it sent back.
 */
export async function returnChangedQueuedStarts(
  { deps: { store } }: Pick<WorkflowHost, 'deps'>,
  files: () => Promise<StartFiles>,
  queued: readonly QueuedResourceStartInspection[],
  failures: ResourceStartDrainFailure[],
  failed: Set<string>
): Promise<Set<string>> {
  const returned = new Set<string>();
  for (const request of queued) {
    if ('error' in request) continue;
    const origin = readResourceStartOrigin(request.launch.run.metadata);
    if (!origin) continue;
    let binding: QueuedBinding | undefined;
    try {
      binding = await queuedBinding(store, origin, files);
      if (binding === 'kept') continue;
      const launch = await store.returnQueuedStartToPreparation({
        requestId: request.id,
        ...origin,
      });
      if (!launch) continue;
      returned.add(request.id);
      await releaseReturned(request.id, launch, failures);
    } catch (error) {
      failures.push({ receiptId: origin.receiptId, error });
      if (binding === 'damaged') failed.add(request.resource);
    }
  }
  return returned;
}

/**
 * Release the source of a queued start that went back to preparation. A failed release is
 * reported, not thrown: the start has left its queue and goes on.
 */
export async function releaseReturned(
  requestId: string,
  launch: PreparedWorkflowLaunch,
  failures: ResourceStartDrainFailure[]
): Promise<void> {
  log.info({ requestId }, 'resource_start.queued_start_returned');
  await releaseQueuedLaunchSource(launch).catch((error: unknown) => {
    failures.push({ receiptId: readResourceStartReceiptId(launch.run.metadata), error });
  });
}

/**
 * Send back to preparation each queued start this process cannot load (`launchableHere`) and
 * would admit now. The pass's own preparation then leaves it for the installed engine as any
 * other start (`leaveForInstalledEngine`), with the reason inspect and attention read. One that
 * still waits for its resource stays queued: that is what keeps it, and sent back it would only
 * be prepared and queued again by each pass of the installed engine.
 */
export async function returnUnloadedStarts(
  { deps: { store } }: Pick<WorkflowHost, 'deps'>,
  queued: readonly QueuedResourceStartInspection[],
  launchable: ReadonlySet<string>,
  failures: ResourceStartDrainFailure[]
): Promise<void> {
  const unloaded = queued.flatMap(request => {
    if ('error' in request || launchable.has(request.id)) return [];
    const origin = readResourceStartOrigin(request.launch.run.metadata);
    return origin ? [{ requestId: request.id, origin }] : [];
  });
  if (unloaded.length === 0) return;
  const admissible = new Set(await store.listDrainableStarts());
  for (const { requestId, origin } of unloaded) {
    if (!admissible.has(requestId)) continue;
    try {
      const launch = await store.returnQueuedStartToPreparation({ requestId, ...origin });
      if (launch) await releaseReturned(requestId, launch, failures);
    } catch (error) {
      failures.push({ receiptId: origin.receiptId, error });
    }
  }
}
