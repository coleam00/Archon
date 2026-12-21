import type { ChatContext, ChatRunEvent, RunActionResult } from '@archon/chat-contract';
import type { BlockButtonAction, ButtonAction } from '@slack/bolt';
import {
  REACTION_FAILURE,
  REACTION_RUNNING,
  REACTION_SUCCESS,
  buildStatusBlocks,
  shownOutcome,
  type NodeSnapshot,
  type NodeState,
  type RunSnapshot,
} from './blocks';
import { SlackAdapter, splitConversationId, type SlackMessageRef } from './adapter';
import { logFailure } from './log';

interface RunState {
  runId: string;
  workflowName: string;
  conversationId: string;
  channel: string;
  threadTs?: string;
  statusMessageTs?: string;
  startedAt: number;
  nodes: Map<string, NodeSnapshot>;
  pendingEdit?: ReturnType<typeof setTimeout>;
  /** The message that started the run, which its reactions mark. */
  trigger?: SlackMessageRef;
}

const STATUS_UPDATE_DEBOUNCE_MS = 500;
const RESUME_NOT_ACCEPTED_NOTE =
  'resume was not accepted; check the run status and resume it manually if still paused';
const CAPACITY_WAIT_NOTE =
  'waiting for capacity; the run stays paused in its place and Archon continues it when its resource frees';

export class SlackWorkflowBridge {
  private readonly runs = new Map<string, RunState>();
  private rendering = Promise.resolve();
  private stopping = false;
  constructor(
    private readonly adapter: SlackAdapter,
    private readonly ctx: ChatContext
  ) {}

  attach(): void {
    this.registerActionHandlers();
  }

  async detach(): Promise<void> {
    this.stopping = true;
    for (const state of this.runs.values()) clearTimeout(state.pendingEdit);
    await this.rendering;
    this.runs.clear();
  }

  private enqueue(render: () => Promise<void>): Promise<void> {
    const rendering = this.rendering.then(render);
    this.rendering = rendering.catch(() => undefined);
    return rendering;
  }

  handleEvent(event: ChatRunEvent): Promise<void> {
    return this.enqueue(() => this.renderEvent(event));
  }

  private async renderEvent(event: ChatRunEvent): Promise<void> {
    switch (event.type) {
      case 'workflow_started': {
        const [channel, threadTs] = splitConversationId(event.conversationId);
        // A resumed run starts again without a trigger of its own and keeps the first one.
        const trigger = event.triggerMessageId
          ? { channel, ts: event.triggerMessageId }
          : this.runs.get(event.runId)?.trigger;
        const state: RunState = {
          runId: event.runId,
          workflowName: event.workflowName,
          conversationId: event.conversationId,
          channel,
          threadTs,
          startedAt: Date.now(),
          nodes: new Map(),
          trigger,
        };
        this.runs.set(event.runId, state);
        if (trigger) await this.addReactionSafe(trigger, REACTION_RUNNING);
        const { blocks, fallbackText } = buildStatusBlocks(this.snapshot(state));
        const result = await this.adapter.getApp().client.chat.postMessage({
          channel,
          thread_ts: threadTs,
          text: fallbackText,
          blocks,
        });
        state.statusMessageTs = result.ts;
        return;
      }
      case 'node_state':
        this.upsertNode(event.runId, event.nodeId, event.nodeName, event.state, event);
        this.scheduleStatusUpdate(event.runId);
        return;
      case 'terminal':
        await this.onTerminal(event);
        return;
    }
  }

  private async onTerminal(event: Extract<ChatRunEvent, { type: 'terminal' }>): Promise<void> {
    const state = this.runs.get(event.runId);
    if (!state) return;
    this.runs.delete(event.runId);
    clearTimeout(state.pendingEdit);
    state.pendingEdit = undefined;
    const { trigger } = state;
    if (trigger) {
      await this.removeReactionSafe(trigger, REACTION_RUNNING);
      const execution = event.status === 'completed' ? REACTION_SUCCESS : REACTION_FAILURE;
      await this.addReactionSafe(trigger, execution);
      const outcome =
        event.authoredOutcome === 'succeeded'
          ? REACTION_SUCCESS
          : event.authoredOutcome === 'failed'
            ? REACTION_FAILURE
            : undefined;
      if (outcome && outcome !== execution) await this.addReactionSafe(trigger, outcome);
    }
    await this.updateStatusMessage(state, {
      status: event.status,
      outcome: shownOutcome(event),
      totalCostUsd: event.totalCostUsd,
      failureReason: event.error,
      failureKind: event.failureKind,
    });
  }

  private upsertNode(
    runId: string,
    nodeId: string,
    nodeName: string,
    state: NodeState,
    extra: { durationMs?: number; error?: string; failureKind?: string } = {}
  ): void {
    const run = this.runs.get(runId);
    if (!run) return;
    run.nodes.set(nodeId, {
      nodeId,
      nodeName,
      state,
      durationMs:
        state === 'completed'
          ? (extra.durationMs ?? run.nodes.get(nodeId)?.durationMs)
          : extra.durationMs,
      error: extra.error,
      failureKind: extra.failureKind,
    });
  }

  private scheduleStatusUpdate(runId: string): void {
    const state = this.runs.get(runId);
    if (!state) return;
    if (this.stopping || state.pendingEdit) return;
    state.pendingEdit = setTimeout(() => {
      state.pendingEdit = undefined;
      // Timer writes share event ordering so an in-flight edit cannot overwrite a newer state.
      void this.enqueue(async () => {
        if (this.runs.get(runId) === state) await this.updateStatusMessage(state);
      }).catch(err => {
        logFailure('slack.bridge_status_update_failed', err);
      });
    }, STATUS_UPDATE_DEBOUNCE_MS);
  }

  private async updateStatusMessage(
    state: RunState,
    overlay: Partial<
      Pick<RunSnapshot, 'status' | 'outcome' | 'totalCostUsd' | 'failureReason' | 'failureKind'>
    > = {}
  ): Promise<boolean> {
    if (!state.statusMessageTs) return false;
    const snapshot: RunSnapshot = { ...this.snapshot(state), ...overlay };
    const { blocks, fallbackText } = buildStatusBlocks(snapshot);
    try {
      await this.adapter.getApp().client.chat.update({
        channel: state.channel,
        ts: state.statusMessageTs,
        text: fallbackText,
        blocks,
      });
      return true;
    } catch (error) {
      logFailure('slack.bridge_status_update_failed', error);
      return false;
    }
  }

  private snapshot(state: RunState): RunSnapshot {
    return {
      runId: state.runId,
      workflowName: state.workflowName,
      startedAt: state.startedAt,
      status: 'running',
      nodes: [...state.nodes.values()],
    };
  }

  private async addReactionSafe(ref: SlackMessageRef, name: string): Promise<void> {
    try {
      await this.adapter.getApp().client.reactions.add({
        channel: ref.channel,
        timestamp: ref.ts,
        name,
      });
    } catch (error) {
      logFailure('slack.bridge_reaction_add_failed', error);
    }
  }

  private async removeReactionSafe(ref: SlackMessageRef, name: string): Promise<void> {
    try {
      await this.adapter.getApp().client.reactions.remove({
        channel: ref.channel,
        timestamp: ref.ts,
        name,
      });
    } catch (error) {
      logFailure('slack.bridge_reaction_remove_failed', error);
    }
  }

  private registerActionHandlers(): void {
    const app = this.adapter.getApp();
    app.action<BlockButtonAction>(/^cancel:/, async ({ ack, body, action }) => {
      await ack();
      await this.handleCancelClick(body, action);
    });
  }

  private async postForbiddenAction(body: BlockButtonAction, text: string): Promise<void> {
    if (!body.channel?.id) return;
    await this.adapter
      .getApp()
      .client.chat.postEphemeral({ channel: body.channel.id, user: body.user.id, text });
  }

  private async handleCancelClick(body: BlockButtonAction, action: ButtonAction): Promise<void> {
    const runId = action.action_id.slice('cancel:'.length);
    if (!runId) return;
    try {
      const response = await this.ctx.runAction({
        runId,
        action: 'cancel',
        sender: { platformUserId: body.user.id },
      });
      if (response.status === 'rejected') return;
      if (response.status === 'forbidden') {
        await this.postForbiddenAction(body, response.message);
        return;
      }
      if (response.status === 'refused') {
        await this.postActionNote(
          body,
          runId,
          `:warning: ${response.message}` +
            (response.abandonHint ? `\n${response.abandonHint}` : '')
        );
        return;
      }
      const result = response.result;
      if (result.kind === 'stopped') {
        await this.postStoppedCancelNote(body, runId, result);
      } else if (result.kind === 'cooperative') {
        await this.postCooperativeCancelNote(body, runId, result);
      } else if (result.kind === 'pending') {
        let note = `Cancelled run \`${runId}\` while it was pending, before its workflow started.`;
        for (const warning of result.cleanupWarnings ?? []) note += `\n:warning: ${warning}`;
        await this.postActionNote(body, runId, note);
      }
    } catch (err) {
      logFailure('action.cancel', err);
      await this.postActionNote(
        body,
        runId,
        `:warning: Could not cancel run \`${runId}\`. Check the server logs or try again.`
      );
    }
  }

  private async postStoppedCancelNote(
    body: BlockButtonAction,
    runId: string,
    result: Extract<RunActionResult, { kind: 'stopped' }>
  ): Promise<void> {
    let note = `Stopped the run's live owner process (pid ${String(result.pid)}), then cancelled the run.`;
    for (const warning of result.cleanupWarnings ?? []) note += `\n:warning: ${warning}`;
    for (const warning of cascadeFailureWarnings(result.cascadeFailures)) note += `\n${warning}`;
    if (result.blockedParentRunId)
      note += `\n:warning: Parent run \`${result.blockedParentRunId}\` was blocked on this sub-run and stays paused. Resume it so it reads this sub-run's outcome, or abandon it too.`;
    await this.postActionNote(body, runId, note);
  }

  private async postCooperativeCancelNote(
    body: BlockButtonAction,
    runId: string,
    result: Extract<RunActionResult, { kind: 'cooperative' }>
  ): Promise<void> {
    const note = result.cancelled
      ? [
          ...(result.cleanupWarnings ?? []).map(warning => `:warning: ${warning}`),
          ...cascadeFailureWarnings(result.cascadeFailures ?? 0),
        ].join('\n')
      : `:information_source: Run \`${runId}\` already finished — nothing to cancel.`;
    if (note) await this.postActionNote(body, runId, note);
  }

  private async postActionNote(
    body: BlockButtonAction,
    runId: string | undefined,
    text: string
  ): Promise<void> {
    const state = runId === undefined ? undefined : this.runs.get(runId);
    const fallbackChannel = body.channel?.id;
    const fallbackThreadTs = body.message?.ts;
    const target = state
      ? { channel: state.channel, thread_ts: state.threadTs }
      : fallbackChannel
        ? { channel: fallbackChannel, thread_ts: fallbackThreadTs }
        : undefined;

    if (!target) {
      logFailure('slack.bridge_action_no_target', new Error('Slack rendering unavailable'));
      return;
    }

    try {
      await this.adapter.getApp().client.chat.postMessage({
        channel: target.channel,
        thread_ts: target.thread_ts,
        text,
      });
    } catch (notifyError) {
      logFailure('slack.bridge_action_notify_failed', notifyError);
    }
  }
}

/**
 * Why the run did not continue. `recorded` is true when the action recorded an answer or a
 * decision first; a plain resume records nothing.
 */
/** What a cancel that cascaded to a run's sub-runs warns of: those it could not cancel. */
function cascadeFailureWarnings(cascadeFailures: number): string[] {
  return cascadeFailures > 0
    ? [
        `:warning: ${String(cascadeFailures)} sub-run(s) could not be cancelled and may still be running — check \`archon workflow status\`.`,
      ]
    : [];
}

function notResumedNote(
  result: Pick<Extract<RunActionResult, { resumed: boolean }>, 'waitingForCapacity' | 'refusal'>,
  recorded: boolean
): string {
  const note = result.waitingForCapacity
    ? CAPACITY_WAIT_NOTE
    : result.refusal
      ? `not resumed: ${result.refusal.message}`
      : RESUME_NOT_ACCEPTED_NOTE;
  return recorded ? `recorded — ${note}` : note;
}

export function resolutionNote(result: RunActionResult): string | undefined {
  switch (result.kind) {
    case 'answered':
      return result.resumed ? 'workflow resumed' : notResumedNote(result, true);
    case 'resumed':
      return result.resumed ? 'workflow resumed' : notResumedNote(result, false);
    case 'pending':
    case 'cooperative':
    case 'stopped':
      return undefined;
  }
}
