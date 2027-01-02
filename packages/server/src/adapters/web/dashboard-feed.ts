/** Everything that writes the console's dashboard stream (`__dashboard__`), started and stopped as one. */
import { getDbNotificationListener } from '@archon/core';
import { getWorkflowEventEmitter } from '@archon/workflows/event-emitter';
import type { WorkflowStoreReader } from '@archon/workflows/store-reader';
import { DashboardEventPoller, wakeOnLocalEvents } from './dashboard-event-poller';
import { PgNotifyListener } from './pg-notify-listener';
import { streamStartsChanged } from './starts-changed';
import type { SSETransport } from './transport';

/**
 * Stream workflow runs started in ANY process (this server, the `archon` CLI, a detached
 * executor) to the console dashboard. The poller follows the store's event feed
 * and is the dashboard's only source of run events. This server's own workflow events wake it at
 * once; on Postgres, LISTEN/NOTIFY wakes it for other processes' runs too (poll
 * becomes a slow backstop); on SQLite other processes' runs wait for the fast poll.
 * A start with no run has no event, so `streamStartsChanged` cues the lists beside it.
 * Returns the stop.
 */
export async function startDashboardFeed(
  store: WorkflowStoreReader,
  transport: SSETransport
): Promise<() => Promise<void>> {
  const poller = new DashboardEventPoller(store);
  const dbNotifier = getDbNotificationListener();
  await poller.start(transport, dbNotifier ? 10_000 : 1_500);
  const stopLocalWake = wakeOnLocalEvents(poller, getWorkflowEventEmitter());
  const stopStartsChanged = await streamStartsChanged(store, transport);
  const pgNotifyListener = dbNotifier ? new PgNotifyListener(dbNotifier, poller) : undefined;
  await pgNotifyListener?.start();
  return async () => {
    stopLocalWake();
    pgNotifyListener?.stop();
    poller.stop();
    await stopStartsChanged();
  };
}
