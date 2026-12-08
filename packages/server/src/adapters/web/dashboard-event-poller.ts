/**
 * Dashboard event poller — the one source of `__dashboard__` frames, for workflow
 * runs started in ANY process, so the web console's Workflow dock updates live.
 *
 * It follows the store's commit-ordered event feed and maps each new
 * dashboard-relevant row once, through `mapWorkflowEventRow`. Runs this server
 * executes and runs a separate process writes (the `archon` CLI, especially
 * `archon workflow run --detach`) take the same path, so each event reaches the
 * dashboard once, in one shape, whichever process owns the run.
 *
 * Three things wake a drain: this process's own workflow events
 * (`wakeOnLocalEvents`), a Postgres NOTIFY (`PgNotifyListener`), and the interval,
 * which is the backstop for any wake that lands before its row is readable.
 */
import { createLogger } from '@archon/paths';
import type { IWorkflowStore, WorkflowEventCursor } from '@archon/workflows/store';
import type { WorkflowEventRow } from '@archon/workflows/schemas/workflow-event';
import type { getWorkflowEventEmitter } from '@archon/workflows/event-emitter';
import { mapWorkflowEventRow, DASHBOARD_SOURCE_EVENT_TYPES } from './workflow-bridge';
import { DASHBOARD_STREAM } from './transport';

const log = createLogger('adapter.web.dashboard-poller');

/** Max rows per feed page; a drain keeps paging until the feed is exhausted. */
const PAGE_LIMIT = 500;
/** Escalate from warn → error after this many consecutive failed drains (a sustained outage). */
const FAILURE_ESCALATION_THRESHOLD = 5;

function mapRowForDashboard(event: WorkflowEventRow): string | null {
  try {
    return mapWorkflowEventRow(event);
  } catch (err) {
    log.warn(
      {
        err,
        eventId: event.id,
        runId: event.workflow_run_id,
        eventType: event.event_type,
      },
      'dashboard_poller.row_mapping_failed'
    );
    return null;
  }
}

export type DashboardEventFeed = Pick<
  IWorkflowStore,
  'getWorkflowEventHead' | 'readWorkflowEventsAfter'
>;

/**
 * The narrow slice of `SSETransport` the poller needs — decouples it from the
 * concrete transport and removes the cast in tests.
 */
export interface DashboardTransport {
  hasActiveStream(conversationId: string): boolean;
  emitWorkflowEvent(conversationId: string, event: string): void;
}

export class DashboardEventPoller {
  private transport: DashboardTransport | null = null;
  private intervalId: ReturnType<typeof setInterval> | null = null;
  private cursor: WorkflowEventCursor | null = null;
  private draining = false;
  private redrainRequested = false;
  private consecutiveFailures = 0;

  constructor(private readonly feed: DashboardEventFeed) {}

  /**
   * Begin polling from the feed's current head — history is never replayed.
   * `intervalMs` is the (SQLite) poll cadence / (Postgres) backstop.
   * A failed head read never fails startup: the first drain reads the head instead.
   */
  async start(transport: DashboardTransport, intervalMs: number): Promise<void> {
    if (this.intervalId) return;
    try {
      this.cursor = await this.feed.getWorkflowEventHead();
    } catch (err) {
      log.warn({ err }, 'dashboard_poller.start_head_failed');
    }
    this.transport = transport;
    this.intervalId = setInterval(() => {
      void this.drain();
    }, intervalMs);
    // Don't let the interval keep the process alive (the HTTP server does that).
    const timer = this.intervalId as unknown as { unref?: () => void };
    if (typeof timer.unref === 'function') timer.unref();
    log.info({ intervalMs }, 'dashboard_poller.started');
  }

  stop(): void {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    this.transport = null;
  }

  /** Drain immediately (e.g. woken by a Postgres NOTIFY). Returns the drain promise. */
  drainNow(): Promise<void> {
    return this.drain();
  }

  private async drain(): Promise<void> {
    if (!this.transport) return;
    // Coalesce: a drain already running absorbs this request (one follow-up pass),
    // so a burst of NOTIFYs collapses into a single trailing drain.
    if (this.draining) {
      this.redrainRequested = true;
      return;
    }

    this.draining = true;
    try {
      do {
        this.redrainRequested = false;
        await this.drainOnce();
      } while (this.redrainRequested);
      this.consecutiveFailures = 0;
    } catch (err) {
      this.consecutiveFailures += 1;
      // A sustained DB outage (vs a transient blip) escalates so it's alertable
      // instead of an indistinguishable warn every interval forever.
      if (this.consecutiveFailures >= FAILURE_ESCALATION_THRESHOLD) {
        log.error(
          { err, consecutiveFailures: this.consecutiveFailures },
          'dashboard_poller.drain_failing_persistently'
        );
      } else {
        log.warn({ err }, 'dashboard_poller.drain_failed');
      }
    } finally {
      this.draining = false;
    }
  }

  private async drainOnce(): Promise<void> {
    const transport = this.transport;
    if (!transport) return;
    if (this.cursor === null) {
      this.cursor = await this.feed.getWorkflowEventHead();
      return;
    }
    // With no dashboard client, keep the cursor at the head so a later-connecting
    // client streams only new events (its initial REST fetch already shows current
    // state — no need to replay the idle gap). The stream is checked again after the
    // head read: a client that connected during it drains from the old cursor, since
    // the head may already cover an event committed after that client connected.
    if (!transport.hasActiveStream(DASHBOARD_STREAM)) {
      const head = await this.feed.getWorkflowEventHead();
      if (!transport.hasActiveStream(DASHBOARD_STREAM)) {
        this.cursor = head;
        return;
      }
    }

    // `next` advances past rows the type filter dropped, so a page can be empty
    // while more events follow it: only a cursor that stops moving means exhausted.
    for (;;) {
      const page = await this.feed.readWorkflowEventsAfter(this.cursor, {
        limit: PAGE_LIMIT,
        eventTypes: DASHBOARD_SOURCE_EVENT_TYPES,
      });
      for (const { event } of page.events) {
        const sse = mapRowForDashboard(event);
        if (sse) transport.emitWorkflowEvent(DASHBOARD_STREAM, sse);
      }
      if (page.next === this.cursor) return;
      this.cursor = page.next;
    }
  }
}

/**
 * Wake the poller on this process's own workflow events, so the server's runs reach
 * the dashboard without waiting for the interval. Returns the unsubscribe.
 *
 * The wake is deferred to the next event-loop tick: the executor emits an event
 * before it issues the event's row write, and that write queues behind the run's
 * earlier writes and the database adapter, all settled in microtasks on SQLite. A
 * drain started inside the emit would read before the row exists. A write still
 * pending after that tick (one waiting behind an open transaction, or a Postgres
 * round trip) is read by the next wake, NOTIFY, or interval drain. `provider_event`s
 * have no dashboard row and arrive by the thousand, so they wake nothing.
 */
export function wakeOnLocalEvents(
  poller: Pick<DashboardEventPoller, 'drainNow'>,
  emitter: Pick<ReturnType<typeof getWorkflowEventEmitter>, 'subscribe'>
): () => void {
  return emitter.subscribe(event => {
    if (event.type === 'provider_event') return;
    setImmediate(() => {
      void poller.drainNow();
    });
  });
}
