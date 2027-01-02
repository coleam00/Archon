import { asksStillOpen } from '@archon/workflows/queue-items-without-run';
import type { StoredItemAsk } from '@archon/workflows/schemas/item-ask';
import { splitAttentionRead } from '@archon/workflows/schemas/attention-degraded';
import { createLogger } from '@archon/paths';
import type { IDatabase } from '@archon/core/db/adapters/types';
import { getDatabase } from '@archon/core/db/connection';
import { findChildRuns, getWorkflowRun, listAttentionQueueRows } from '@archon/core/db/workflows';
import { listOpenItemAsks } from '@archon/core/db/item-asks';
import { getHoldingItemEnd } from '@archon/core/db/item-ends';
import { listNotifiedTerminalRuns, settleNotifiedRuns } from '@archon/core/db/push-notice-runs';
import {
  attentionConversationPlatforms,
  insertWorkflowEvent,
  listAttentionNotices,
  listUndeliveredPauseNotices,
  persistWorkflowEvent,
  type AttentionNoticeRecord,
} from '@archon/core/db/workflow-events';
import {
  askNoticeRow,
  selectAttentionNotices,
  stallNotice,
  stallRows,
  unsentAsks,
  type AttentionNotice,
  type NoticeDestination,
  type SelectedNotice,
} from '@archon/core/services/attention-notices';
import { observeRunOwner } from '@archon/core/services/run-attention-watch';
import type { AttentionNoticeData } from '@archon/workflows/schemas/attention-notice';

export const PUSH_DESTINATION_STATES = [
  'active',
  'no_subscribers',
  'plugin_down',
  'misconfigured',
] as const;
export type PushDestinationState = (typeof PUSH_DESTINATION_STATES)[number];
export type PushDeliveryResult = Pick<AttentionNoticeData, 'conversationId'>;
/** How a destination takes the questions finished runs leave, which no run holds. */
export interface AskPush {
  /** From when it takes them: one opened earlier is never sent. Null while nobody receives. */
  since(): Promise<Date | null>;
  deliver(ask: StoredItemAsk): Promise<PushDeliveryResult>;
}
export interface PushDestination extends NoticeDestination {
  /** Absent for a destination that is not sent them, such as a chat channel. */
  readonly asks?: AskPush;
  state(): Promise<PushDestinationState>;
  deliver(notice: AttentionNotice, previous?: AttentionNoticeData): Promise<PushDeliveryResult>;
}

/**
 * Record every open pause, and every raised stall when `destination` takes them, as already
 * noticed, so activating it sends nothing for runs that needed someone before. Runs inside
 * the caller's transaction.
 */
export async function recordActivationBaseline(
  destination: NoticeDestination,
  inlinePlatforms: ReadonlySet<string>,
  query: IDatabase['query']
): Promise<void> {
  const { values: runs, degraded } = splitAttentionRead(await listAttentionQueueRows(query));
  for (const report of degraded) {
    createLogger('server.attention-router').error(
      { runId: report.runId },
      'attention.read_degraded'
    );
  }
  const conversationPlatforms = await attentionConversationPlatforms(
    runs.map(run => run.id),
    query
  );
  const undeliveredNotices = await listUndeliveredPauseNotices(
    runs.map(run => run.id),
    query
  );
  const { baselines } = selectAttentionNotices({
    runs,
    terminalRuns: [],
    ledger: [],
    destinations: [destination],
    initialized: new Set(),
    conversationPlatforms,
    inlinePlatforms,
    undeliveredNotices,
  });
  await insertRows(query, baselines);
}

/**
 * A selected notice as it holds right before it is sent. Earlier deliveries of the same scan
 * take time, so a stall is read again: undefined once it cleared, or while the process that
 * raised it is provably gone, which is a lost owner and not a stall.
 */
async function noticeToSend(notice: SelectedNotice): Promise<AttentionNotice | undefined> {
  if (notice.kind !== 'stalled') return notice;
  if ((await observeRunOwner({ findChildRuns, getWorkflowRun }, notice.run)) === 'unreachable')
    return undefined;
  const run = await getWorkflowRun(notice.run.id);
  return run ? stallNotice(notice, run) : undefined;
}

/** Record a delivery: a pause or finish under its key, a stall under every call it covered. */
async function recordDelivery(
  notice: AttentionNotice,
  { conversationId }: PushDeliveryResult
): Promise<void> {
  if (notice.kind !== 'stalled') {
    const { run, destination, key } = notice;
    await persistWorkflowEvent({
      workflow_run_id: run.id,
      event_type: 'attention_notice_sent',
      data: { destination, key, conversationId },
    });
    return;
  }
  const rows = stallRows(notice).map((row, index) =>
    index === 0 ? { ...row, data: { ...row.data, delivered: true as const } } : row
  );
  await getDatabase().withTransaction(query => insertRows(query, rows));
}

async function insertRows(
  query: IDatabase['query'],
  rows: readonly AttentionNoticeRecord[]
): Promise<void> {
  for (const { runId, data } of rows)
    await insertWorkflowEvent(query, {
      workflow_run_id: runId,
      event_type: 'attention_notice_sent',
      data,
    });
}

export class AttentionRouter {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private scanning: Promise<void> | undefined;
  private stopped = true;
  private readonly log = createLogger('server.attention-router');
  private readonly states = new Map<string, PushDestinationState>();

  constructor(
    private readonly destinations: readonly PushDestination[],
    private readonly inlinePlatforms: ReadonlySet<string>
  ) {}

  health(): { id: string; state: PushDestinationState }[] {
    return this.destinations.map(destination => ({
      id: destination.id,
      state: this.states.get(destination.id) ?? 'no_subscribers',
    }));
  }

  scan(): Promise<void> {
    this.scanning ??= this.scanOnce().finally(() => {
      this.scanning = undefined;
    });
    return this.scanning;
  }

  private async scanOnce(): Promise<void> {
    const active: PushDestination[] = [];
    for (const destination of this.destinations) {
      const state = await destination.state();
      this.states.set(destination.id, state);
      if (state === 'active') active.push(destination);
    }
    if (active.length === 0) return;
    const [entries, terminalRuns] = await Promise.all([
      listAttentionQueueRows(),
      listNotifiedTerminalRuns(),
    ]);
    const { values: runs, degraded } = splitAttentionRead(entries);
    for (const report of degraded) {
      this.log.error({ runId: report.runId }, 'attention.read_degraded');
    }
    const runIds = [...runs, ...terminalRuns].map(run => run.id);
    const [ledger, conversationPlatforms, undeliveredNotices] = await Promise.all([
      listAttentionNotices(runIds),
      attentionConversationPlatforms(runs.map(run => run.id)),
      listUndeliveredPauseNotices(runs.map(run => run.id)),
    ]);
    // A destination registers only after its durable activation baseline has committed.
    const { pushes, baselines } = selectAttentionNotices({
      runs,
      terminalRuns,
      ledger,
      destinations: active,
      initialized: new Set(active.map(d => d.id)),
      conversationPlatforms,
      inlinePlatforms: this.inlinePlatforms,
      undeliveredNotices,
    });
    for (const selected of pushes) {
      const destination = active.find(d => d.id === selected.destination);
      if (!destination) continue;
      try {
        const notice = await noticeToSend(selected);
        if (!notice) continue;
        const previous = notice.kind === 'stalled' ? undefined : notice.previous;
        const result = await destination.deliver(notice, previous);
        // Sending first permits a duplicate after a crash; recording first could lose the notice.
        await recordDelivery(notice, result);
        this.log.info('attention.notice_sent');
      } catch (err) {
        this.log.error(
          { err, destination: destination.id, runId: selected.run.id },
          'attention.notice_failed'
        );
      }
    }
    // Calls that joined a stall the destination already knows.
    for (const { runId, data } of baselines)
      await persistWorkflowEvent({
        workflow_run_id: runId,
        event_type: 'attention_notice_sent',
        data,
      });
    await this.pushAsks(active);
    await settleNotifiedRuns();
  }

  private async pushAsks(active: readonly PushDestination[]): Promise<void> {
    for (const { id, asks } of active) if (asks) await this.pushAsksTo(id, asks);
  }

  /** Send `destination` each open question of a finished run once, but for one on an ended item. */
  private async pushAsksTo(destination: string, push: AskPush): Promise<void> {
    const since = await push.since();
    if (since === null) return;
    const { values: open, degraded } = splitAttentionRead(await listOpenItemAsks());
    for (const report of degraded)
      this.log.error({ runId: report.runId }, 'attention.read_degraded');
    const ledger = await listAttentionNotices([...new Set(open.map(ask => ask.runId))]);
    // Item ends are read last, so a scan with nothing new to send reads none.
    const unsent = unsentAsks(open, ledger, destination, since);
    for (const ask of await asksStillOpen({ getHoldingItemEnd }, unsent)) {
      try {
        const { conversationId } = await push.deliver(ask);
        // Sending first permits a duplicate after a crash; recording first could lose the notice.
        const { runId, data } = askNoticeRow(ask, destination);
        await persistWorkflowEvent({
          workflow_run_id: runId,
          event_type: 'attention_notice_sent',
          data: { ...data, conversationId },
        });
        this.log.info('attention.notice_sent');
      } catch (err) {
        this.log.error({ err, destination, runId: ask.runId }, 'attention.notice_failed');
      }
    }
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const tick = async (): Promise<void> => {
      try {
        await this.scan();
      } catch (err) {
        this.log.error({ err }, 'attention.scan_failed');
      }
      if (!this.stopped) {
        this.timer = setTimeout(() => {
          void tick();
        }, 5000);
        this.timer.unref();
      }
    };
    void tick();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.scanning;
  }
}
