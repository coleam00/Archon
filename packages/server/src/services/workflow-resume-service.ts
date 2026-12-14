import { removedAdapterReason } from '@archon/adapters/retired-adapters';
import type { IPlatformAdapter } from '@archon/core';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { toPersistedMessageMetadata } from '@archon/core/types';
import * as conversationDb from '@archon/core/db/conversations';
import { resumeWorkflowContinuation } from '@archon/core/workflows/continuation-host';
import {
  unverifiableSourceGuidance,
  wakeDueWorkflowContinuations,
  type ContinuationAdmission,
} from '@archon/core/workflows/continuation-resume';
import { HeadlessPlatform } from '@archon/core/workflows/headless-platform';
import { recordWakePass, WAKE_PASS_INTERVAL_MS } from '@archon/core/workflows/wake-last-pass';
import { createLogger } from '@archon/paths';
import { TerminalStatusWriteError } from '@archon/workflows/terminal-status-write';
import { runResultMessage } from '@archon/core/workflows/run-result-message';
import { spellWorkflowCommand, type IWorkflowPlatform } from '@archon/workflows/deps';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { ResumeRequestCursor } from '@archon/workflows/store';
import type { ResumeRefusal } from '@archon/core/operations/workflow-operations';
import type { RunOperationDeps } from '@archon/core/operations/run-operations';
import { notContinuableHere, resumeStateRefusal } from '@archon/core/operations/run-resume-refusal';
import { createSqlWorkflowHost } from '@archon/core/workflows/sql-host';
import { checkedResumeCursor } from '@archon/workflows/store';
import type { WebAdapter } from '../adapters/web';

const log = createLogger('workflow-resume-service');
let continuationScheduler: ReturnType<typeof setInterval> | undefined;
let scanInProgress = false;

/** A platform that may also show a worker conversation's run in its parent conversation. */
type WorkflowResumePlatform = IWorkflowPlatform &
  Pick<IPlatformAdapter, 'prepareBackgroundConversation'>;

export interface WorkflowResumeDestination {
  platform: WorkflowResumePlatform;
  conversationId: string;
  resultConversationId?: string;
}

export type WorkflowResumeTarget =
  | { kind: 'platform'; destination: WorkflowResumeDestination }
  | { kind: 'headless' }
  | { kind: 'unavailable'; reason: string };

export type WorkflowResumeDestinationResolver = (run: WorkflowRun) => Promise<WorkflowResumeTarget>;

export function workflowResumeConversationId(run: WorkflowRun): string | null {
  return run.conversation_id ?? run.parent_conversation_id;
}

/** A run's origin platform has no adapter; a removed bundled adapter says so. */
function unavailableAdapter(platformType: string): { kind: 'unavailable'; reason: string } {
  return {
    kind: 'unavailable',
    reason: removedAdapterReason(platformType) ?? `origin adapter '${platformType}' is unavailable`,
  };
}

export function workflowResumeTargetForConversation(
  conversation: { platform_type: string; platform_conversation_id: string | null },
  platforms: ReadonlyMap<string, WorkflowResumePlatform>,
  executionConversationId?: string,
  resultConversationId?: string
): WorkflowResumeTarget {
  if (conversation.platform_type === 'cli' || conversation.platform_type === 'api') {
    return { kind: 'headless' };
  }
  if (!conversation.platform_conversation_id) {
    return { kind: 'unavailable', reason: 'origin conversation has no platform id' };
  }
  const platform = platforms.get(conversation.platform_type);
  if (platform === undefined) return unavailableAdapter(conversation.platform_type);
  return {
    kind: 'platform',
    destination: {
      platform,
      conversationId: executionConversationId ?? conversation.platform_conversation_id,
      ...(resultConversationId !== undefined
        ? { resultConversationId }
        : conversation.platform_type === 'web'
          ? { resultConversationId: conversation.platform_conversation_id }
          : {}),
    },
  };
}

export async function workflowResumeTargetForRun(
  run: WorkflowRun,
  platforms: ReadonlyMap<string, WorkflowResumePlatform>
): Promise<WorkflowResumeTarget> {
  const conversationId = workflowResumeConversationId(run);
  if (conversationId === null) return { kind: 'headless' };
  const conversation = await conversationDb.getConversationById(conversationId);
  if (!conversation) {
    return { kind: 'unavailable', reason: 'origin conversation no longer exists' };
  }
  if (run.parent_conversation_id === null || run.conversation_id === null) {
    return workflowResumeTargetForConversation(conversation, platforms);
  }

  const parent = await conversationDb.getConversationById(run.parent_conversation_id);
  if (!parent?.platform_conversation_id) {
    return { kind: 'unavailable', reason: 'parent conversation no longer exists' };
  }
  if (!conversation.platform_conversation_id) {
    return { kind: 'unavailable', reason: 'worker conversation has no platform id' };
  }
  return workflowResumeTargetForConversation(
    parent,
    platforms,
    conversation.platform_conversation_id,
    parent.platform_conversation_id
  );
}

/**
 * How a server-side resume ended: the run continues, the resume was refused with the run
 * unchanged, or this host cannot resume it (`reason` says why). An unexpected failure is
 * thrown, never reported as a refusal.
 */
export type ServerResumeOutcome =
  | { kind: 'resumed' }
  | { kind: 'refused'; refusal: ResumeRefusal }
  | { kind: 'unavailable'; reason: string };

export async function resumeWorkflowRunFromServer(
  host: WorkflowHost,
  run: WorkflowRun,
  actorUserId?: string,
  target: WorkflowResumeTarget = { kind: 'headless' },
  cursor?: ResumeRequestCursor
): Promise<ServerResumeOutcome> {
  const admission = await admitFromServer(host, run, async () => target, cursor, actorUserId);
  if (admission.kind === 'unavailable' && admission.sourceError) {
    log.warn(
      { err: admission.sourceError, runId: run.id, path: admission.sourceError.path },
      `Cannot resume run ${run.id}: ${unverifiableSourceGuidance(run.id, admission.sourceError)}`
    );
  }
  switch (admission.kind) {
    case 'accepted':
      return { kind: 'resumed' };
    case 'refused':
      return { kind: 'refused', refusal: admission.refusal };
    case 'unavailable':
      return { kind: 'unavailable', reason: admission.reason };
  }
}

/** Where the run was started: a web chat, a conversation this server cannot reach, or none. */
async function startingChat(
  run: Pick<WorkflowRun, 'parent_conversation_id'>
): Promise<{ kind: 'web'; conversationId: string } | { kind: 'elsewhere' } | { kind: 'none' }> {
  // Every CLI-launched run (#2008).
  if (!run.parent_conversation_id) return { kind: 'none' };
  const parent = await conversationDb.getConversationById(run.parent_conversation_id);
  return parent?.platform_conversation_id && parent.platform_type === 'web'
    ? { kind: 'web', conversationId: parent.platform_conversation_id }
    : { kind: 'elsewhere' };
}

/**
 * How this server continues a resume the `run_resume` operation admitted: on its own host, in
 * the web chat the run was started from (whose chat is told), or headless for a run with no
 * chat. A run started from another platform's conversation is not continued here; its refusal
 * names the CLI on the host that runs it.
 */
export function serverContinueRun(webAdapter: WebAdapter): RunOperationDeps['continueRun'] {
  return async (run, actor) => {
    const chat = await startingChat(run);
    if (chat.kind === 'elsewhere')
      return {
        ok: false,
        refusal: notContinuableHere(
          run.id,
          "the run's parent conversation is not a web conversation"
        ),
      };
    // Child worktrees belong to whoever resumed; credentials stay those of the run's starter.
    const outcome = await resumeWorkflowRunFromServer(
      createSqlWorkflowHost(),
      run,
      actor.kind === 'user' ? actor.userId : undefined,
      chat.kind === 'web'
        ? await workflowResumeTargetForRun(run, new Map([['web', webAdapter]]))
        : undefined,
      checkedResumeCursor(run)
    );
    if (outcome.kind === 'refused')
      return { ok: false, refusal: resumeStateRefusal(outcome.refusal) };
    if (outcome.kind === 'unavailable')
      return { ok: false, refusal: notContinuableHere(run.id, outcome.reason) };
    log.info({ runId: run.id, workflowName: run.workflow_name }, 'workflow_run_resumed');
    if (chat.kind === 'web') {
      // The run continues whether or not its chat can be told.
      await webAdapter
        .sendNotice(chat.conversationId, `▶️ **Resuming** workflow \`${run.workflow_name}\`.`)
        .catch((err: unknown) => {
          log.warn({ err, runId: run.id }, 'workflow_run_resume_notice_failed');
        });
    }
    return { ok: true };
  };
}

/**
 * Shows the run's progress in its parent conversation when it executes in a worker's, as its
 * first launch did. The caller awaits the returned function once the run settles.
 */
async function followInParent(
  destination: WorkflowResumeDestination | undefined
): Promise<(() => Promise<void>) | undefined> {
  const parentConversationId = destination?.resultConversationId;
  if (
    destination === undefined ||
    parentConversationId === undefined ||
    parentConversationId === destination.conversationId
  )
    return undefined;
  return destination.platform.prepareBackgroundConversation?.({
    workerConversationId: destination.conversationId,
    parentConversationId,
  });
}

/**
 * Post the settled run's result card where its origin reads results. A success's card follows
 * the one rule every chat result follows (`runResultMessage`).
 */
async function surfaceEnd(
  destination: WorkflowResumeDestination | undefined,
  run: WorkflowRun,
  message: () => Promise<string | undefined> | string | undefined
): Promise<void> {
  if (destination?.resultConversationId === undefined) return;
  try {
    const text = await message();
    if (text === undefined) return;
    await destination.platform.sendMessage(destination.resultConversationId, text, {
      category: 'workflow_result',
      segment: 'new',
      workflowResult: { workflowName: run.workflow_name, runId: run.id },
    });
  } catch (error) {
    log.warn({ err: error as Error, runId: run.id }, 'workflow_resume_result_surface_failed');
  }
}

async function admitFromServer(
  host: WorkflowHost,
  run: WorkflowRun,
  resolveTarget: WorkflowResumeDestinationResolver,
  cursor?: ResumeRequestCursor,
  actorUserId?: string
): Promise<ContinuationAdmission> {
  let destination: WorkflowResumeDestination | undefined;
  let finishConversation: (() => Promise<void>) | undefined;
  const admission = await resumeWorkflowContinuation(
    host,
    run.id,
    async freshRun => {
      const historyConversationId = workflowResumeConversationId(freshRun);
      const target = await resolveTarget(freshRun);
      if (target.kind === 'unavailable') return target;
      if (target.kind === 'headless' && historyConversationId) {
        const conversation =
          await host.records.conversations.getConversationById(historyConversationId);
        if (!conversation)
          return { kind: 'unavailable', reason: 'origin conversation no longer exists' };
        if (conversation.platform_type !== 'cli' && conversation.platform_type !== 'api') {
          return unavailableAdapter(conversation.platform_type);
        }
      }
      destination = target.kind === 'platform' ? target.destination : undefined;
      return {
        kind: 'ready',
        platform:
          destination?.platform ??
          new HeadlessPlatform(
            historyConversationId
              ? async (message, metadata): Promise<void> => {
                  await host.records.messages.addMessage(
                    historyConversationId,
                    'assistant',
                    message,
                    toPersistedMessageMetadata(metadata)
                  );
                }
              : undefined
          ),
        conversationId: destination?.conversationId ?? freshRun.conversation_id ?? freshRun.id,
        onAccepted: async () => {
          finishConversation = await followInParent(destination);
        },
      };
    },
    cursor,
    actorUserId
  );
  if (admission.kind === 'unavailable' && !admission.sourceError) {
    log.warn(
      { runId: run.id, reason: admission.reason },
      'workflow_resume_destination_unavailable'
    );
  }
  if (admission.kind === 'accepted') {
    const resumableRun = admission.run;
    void admission.settled
      .then(
        result =>
          surfaceEnd(destination, resumableRun, () =>
            runResultMessage(host.deps.store, resumableRun.workflow_name, resumableRun.id, result)
          ),
        (error: unknown) => {
          // A run whose terminal status could not be written is NOT an ordinary failure:
          // its row still reads `running`, and `listDueWorkflowContinuations` only selects
          // paused/failed rows, so nothing will revisit it. Marking it failed here would
          // use the write channel that just failed — either it fails again, or it succeeds
          // and buries the real error under a generic "headless resume failed". Escalate
          // under its own tag instead and leave the row for an operator to resolve.
          const unsaved = error instanceof TerminalStatusWriteError;
          log.error(
            {
              err: error as Error,
              runId: resumableRun.id,
              workflowName: resumableRun.workflow_name,
            },
            unsaved
              ? 'workflow_resume_headless_terminal_write_failed'
              : 'workflow_resume_headless_execute_failed'
          );
          if (!destination) return;
          const get = spellWorkflowCommand(destination.platform, `get ${resumableRun.id}`);
          return surfaceEnd(destination, resumableRun, () =>
            unsaved
              ? `⚠️ Run \`${resumableRun.id.slice(0, 8)}\` of **${resumableRun.workflow_name}** finished, but its ` +
                'final status could not be saved. The run may still show as running — check it ' +
                `with \`${get}\` before starting another.`
              : `Workflow **${resumableRun.workflow_name}** failed: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      )
      .finally(() => finishConversation?.())
      .catch((error: unknown) => {
        log.error(
          { err: error as Error, runId: resumableRun.id },
          'workflow_resume_headless_completion_failed'
        );
      });
  }
  return admission;
}

export interface WorkflowContinuationSchedulerOptions {
  /** Continue due runs on each tick. Absent under `archon serve --no-wake`: this server then continues no run and writes no watch waker record. */
  wake?: { host: WorkflowHost; resolveDestination?: WorkflowResumeDestinationResolver };
  /** The server's other per-tick work, which runs whether or not this server wakes. */
  onTick?: () => void;
}

/**
 * The server owns the tick's cadence and overlap. The wake pass is one of the tick's jobs and
 * optional; independent hosts that wake compete for a run through the engine CAS.
 */
export function startWorkflowContinuationScheduler(
  options: WorkflowContinuationSchedulerOptions
): void {
  if (continuationScheduler !== undefined) return;
  const { wake, onTick } = options;
  const tick = (): void => {
    if (wake && !scanInProgress) {
      scanInProgress = true;
      void wakeDueWorkflowContinuations(wake.host.deps.store, new Date(), (run, cursor) =>
        admitFromServer(
          wake.host,
          run,
          wake.resolveDestination ?? (async () => ({ kind: 'headless' })),
          cursor
        )
      )
        .then(
          outcomes =>
            outcomes.some(outcome => outcome.kind === 'failed' || outcome.deferError !== undefined)
              ? ['a continuation failed; archon workflow runs shows which']
              : [],
          (error: unknown) => {
            log.error({ err: error }, 'workflow_continuation_scan_failed');
            return [error instanceof Error ? error.message : String(error)];
          }
        )
        // The record attention reads to tell that a waker passes (`wakerAbsence`).
        .then(errors => recordWakePass('watch', errors.length === 0, errors))
        .catch((error: unknown) => {
          log.warn({ err: error }, 'workflow_continuation_pass_record_failed');
        })
        .finally(() => {
          scanInProgress = false;
        });
    }
    onTick?.();
  };
  tick();
  continuationScheduler = setInterval(tick, WAKE_PASS_INTERVAL_MS);
  continuationScheduler.unref?.();
}

export function stopWorkflowContinuationScheduler(): void {
  if (continuationScheduler === undefined) return;
  clearInterval(continuationScheduler);
  continuationScheduler = undefined;
}
