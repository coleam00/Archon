/**
 * The dashboard stream's cue that a start, a hold or a run row changed, in any process. A start
 * with no run has no event to follow, and a run sends its first only once its setup is done, so
 * `dashboard-event-poller.ts` cannot tell of either. The store's attention signal moves at each
 * such write (`subscribeAttention`); it moves for others too, and a page that reads once more than
 * it had to loses nothing.
 */
import type { IWorkflowStore } from '@archon/workflows/store';
import { DASHBOARD_STREAM, type SSETransport } from './transport';
import type { StartsChangedSseEvent } from './workflow-event.schemas';

/** Sends the cue to the open pages at each move; returns the stop, which ends the signal's reads. */
export async function streamStartsChanged(
  store: Pick<IWorkflowStore, 'subscribeAttention'>,
  transport: Pick<SSETransport, 'hasActiveStream' | 'emitWorkflowEvent'>
): Promise<() => Promise<void>> {
  const unsubscribe = await store.subscribeAttention?.(() => {
    // Never held for a page that is away: it reads its lists again when it connects, and the held
    // cues would push the run events out of the transport's buffer.
    if (!transport.hasActiveStream(DASHBOARD_STREAM)) return;
    const cue: StartsChangedSseEvent = { type: 'starts_changed', timestamp: Date.now() };
    transport.emitWorkflowEvent(DASHBOARD_STREAM, JSON.stringify(cue));
  });
  return async () => {
    await unsubscribe?.();
  };
}
