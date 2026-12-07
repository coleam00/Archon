import { splitAttentionRead } from '@archon/workflows/schemas/attention-degraded';
import { createLogger } from '@archon/paths';
import type { IDatabase } from '@archon/core/db';
import {
  getWorkflowRun,
  listAttentionQueueRows,
  listNotifiedTerminalRuns,
} from '@archon/core/db/workflows';
import {
  attentionConversationPlatforms,
  insertWorkflowEvent,
  listAttentionNotices,
  listUndeliveredPauseNotices,
  persistWorkflowEvent,
} from '@archon/core/db/workflow-events';
import {
  currentStall,
  selectAttentionNotices,
  type AttentionNotice,
  type NoticeDestination,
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
export interface PushDestination extends NoticeDestination {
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
  for (const baseline of baselines)
    await insertWorkflowEvent(query, {
      workflow_run_id: baseline.runId,
      event_type: 'attention_notice_sent',
      data: baseline.data,
    });
}

/**
 * A selected notice as it holds right before it is sent. Earlier deliveries of the same scan
 * take time, so a stall is read again: undefined once it cleared, or while the process that
 * raised it is provably gone, which is a lost owner and not a stall.
 */
async function noticeToSend(notice: AttentionNotice): Promise<AttentionNotice | undefined> {
  if (notice.kind !== 'stalled') return notice;
  if ((await observeRunOwner({ getWorkflowRun }, notice.run)) === 'unreachable') return undefined;
  const run = await getWorkflowRun(notice.run.id);
  const stall = run ? currentStall(run, notice.key) : undefined;
  return run && stall ? { ...notice, run, stall } : undefined;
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
        const result = await destination.deliver(notice, notice.previous);
        // Sending first permits a duplicate after a crash; recording first could lose the notice.
        await persistWorkflowEvent({
          workflow_run_id: notice.run.id,
          event_type: 'attention_notice_sent',
          data: {
            destination: destination.id,
            key: notice.key,
            conversationId: result.conversationId,
          },
        });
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
