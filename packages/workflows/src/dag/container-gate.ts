/**
 * Container run lifecycle: the lifecycle events, suspend-on-pause, and the engine-level
 * write-back decision that runs after the last node before a container run completes.
 */
import { randomUUID } from 'node:crypto';
import {
  pauseWaitRespectingExternalTransition,
  sendPauseNotice,
  publishContainerPause,
  type ContainerPauseBoundary,
  type ContainerPauseReceipt,
} from './pause';
import type { IWorkflowPlatform, WorkflowDeps } from '../deps';
import type { ExecutionContext } from '@archon/provider-contract';
import {
  WRITEBACK_GATE_NODE_ID,
  type ContainerRunContext,
  type OverlayChangeSummary,
} from '../container-context';
import {
  attentionOccurrence,
  readWorkflowWaitContext,
  type WorkflowAttentionWaitContext,
} from '../schemas/workflow-run';
import { isApprovalContext } from '../schemas';
import { attentionNotification } from './nodes/wait/wait';
import { getWorkflowEventEmitter } from '../event-emitter';
import { safeSendMessage } from '../platform-messages';
import { getLog } from './log';
import { spellRunCommand, CLI_WORKFLOW_SURFACE } from '../deps';

/**
 * Emit + persist a container-lifecycle event (fire-and-forget DB write), so the
 * create/stop/resume/write-back phases surface in all three logging layers.
 */
function emitContainerLifecycleEvent(
  deps: WorkflowDeps,
  runId: string,
  phase: ContainerLifecyclePhase,
  eventType: ContainerLifecycleDbEvent,
  containerId?: string,
  data: Record<string, unknown> = {}
): void {
  getWorkflowEventEmitter().emit({
    type: 'container_lifecycle',
    runId,
    phase,
    ...(containerId ? { containerId } : {}),
  });
  deps.store
    .createWorkflowEvent({
      workflow_run_id: runId,
      event_type: eventType,
      step_name: 'container',
      data: { ...(containerId ? { containerId } : {}), ...data },
    })
    .catch((err: Error) => {
      getLog().error({ err, workflowRunId: runId, eventType }, 'workflow_event_persist_failed');
    });
}

/** Container-lifecycle phases carried by the emitter event (superset of the DB rows). */
type ContainerLifecyclePhase =
  | 'created'
  | 'stopped'
  | 'resumed'
  | 'destroyed'
  | 'writeback_requested'
  | 'writeback_applied'
  | 'writeback_discarded';

/** DB `workflow_events.event_type` values written best-effort beside the lifecycle signal. */
type ContainerLifecycleDbEvent =
  | 'container_created'
  | 'container_stopped'
  | 'container_resumed'
  | 'container_destroyed'
  | 'writeback_requested'
  | 'writeback_applied'
  | 'writeback_discarded';

/** The stop attempt must settle before the run becomes resumable. */
export async function suspendContainerForPause(
  containerCtx: ContainerRunContext
): Promise<ContainerSuspendOutcome> {
  try {
    await containerCtx.backend.suspend(containerCtx.envId);
    getLog().info({ envId: containerCtx.envId }, 'dag.container_suspend_finished');
    return { stopped: true };
  } catch (error) {
    getLog().error({ err: error, envId: containerCtx.envId }, 'dag.container_suspend_failed');
    return { stopped: false, error };
  }
}

export type ContainerSuspendOutcome = { stopped: true } | { stopped: false; error: unknown };

export async function reportContainerSuspension(
  deps: WorkflowDeps,
  platform: IWorkflowPlatform,
  conversationId: string,
  containerCtx: ContainerRunContext,
  execContext: Extract<ExecutionContext, { kind: 'container' }>,
  runId: string,
  outcome: ContainerSuspendOutcome
): Promise<void> {
  if (outcome.stopped) {
    emitContainerLifecycleEvent(
      deps,
      runId,
      'stopped',
      'container_stopped',
      execContext.containerId
    );
    getLog().info({ runId, envId: containerCtx.envId }, 'dag.container_suspended_on_pause');
  } else {
    const err = outcome.error;
    getLog().error(
      { err, runId, envId: containerCtx.envId },
      'dag.container_suspend_on_pause_failed'
    );
    await safeSendMessage(
      platform,
      conversationId,
      `⚠️ Run paused, but its isolation container could not be stopped: ${
        err instanceof Error ? err.message : String(err)
      }. It keeps running until resume/teardown reclaims it.`,
      { workflowId: runId }
    );
  }
}

export async function recordContainerSuspendWarning(
  deps: WorkflowDeps,
  runId: string,
  outcome: ContainerSuspendOutcome
): Promise<void> {
  if (outcome.stopped) return;
  const err = outcome.error;
  const warning = `Isolation container could not be stopped: ${err instanceof Error ? err.message : String(err)}`;
  await deps.store
    .createWorkflowEvent({
      workflow_run_id: runId,
      event_type: 'workflow_cleanup_warning',
      step_name: 'container',
      data: { warnings: [warning] },
    })
    .catch((persistError: unknown) => {
      getLog().error({ err: persistError, runId }, 'dag.container_suspend_warning_persist_failed');
    });
}

/**
 * Sanitize an AGENT-CONTROLLED string (a file path or symlink target) before it is
 * interpolated into the write-back wait's message (R2-F3). The container agent chooses
 * these, so a raw newline could forge extra lines in the approver's view and Markdown
 * could forge formatting/links. We (1) replace every control char (C0/C1, incl.
 * newline/CR/tab) with a visible `?`, then (2) wrap the result in inline code with
 * backticks escaped, so the whole token renders literally and inertly regardless of
 * its content. Truncated to keep one entry from dominating the message.
 */
function sanitizeGateText(value: string): string {
  // Matches control characters on purpose, to neutralize them.
  const noControl = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');
  const capped = noControl.length > 300 ? `${noControl.slice(0, 300)}…` : noControl;
  return `\`${capped.replace(/`/g, "'")}\``;
}

/** Render the write-back change summary and what each answer does, for the wait's message. */
function renderWriteBackSummary(summary: OverlayChangeSummary): string {
  const { added, modified, deleted, symlinks, skipped, totalCount, truncated } = summary;
  // Faithfully represent what apply will do (M1): files by kind, symlinks as
  // `path -> target`, and the entries apply will skip (escaping symlinks among them). The approver sees exactly what lands and what won't.
  // Every agent-controlled path/target is sanitized (R2-F3) so it can't forge lines
  // or Markdown in the approver's view.
  const preview = [
    ...added.map(p => `+ ${sanitizeGateText(p)}`),
    ...modified.map(p => `~ ${sanitizeGateText(p)}`),
    ...deleted.map(p => `- ${sanitizeGateText(p)}`),
    ...symlinks.map(s => `@ ${sanitizeGateText(s.path)} -> ${sanitizeGateText(s.target)}`),
  ].slice(0, 25);
  const lines = [
    '**Container run finished — review the changes before they touch the live folder.**',
    '',
    `${totalCount} change(s): ${added.length} added, ${modified.length} modified, ${deleted.length} deleted, ${symlinks.length} symlink(s):`,
    ...preview.map(p => `  ${p}`),
  ];
  if (truncated || totalCount > preview.length) {
    lines.push(`  … and ${totalCount - preview.length} more`);
  }
  if (skipped.length > 0) {
    lines.push(
      '',
      `${skipped.length} entr${skipped.length === 1 ? 'y' : 'ies'} will be SKIPPED (special files / unsafe / escaping):`
    );
    for (const s of skipped.slice(0, 10)) {
      lines.push(`  ! ${sanitizeGateText(s.path)} (${sanitizeGateText(s.reason)})`);
    }
    if (skipped.length > 10) lines.push(`  … and ${skipped.length - 10} more`);
  }
  lines.push(
    '',
    'Answer apply to write these changes to the live folder, or discard to drop them (the live folder stays untouched).'
  );
  return lines.join('\n');
}

/**
 * The write-back wait's two choices. An answer's `decision` is the option id, so the id
 * is the decision itself.
 */
const WRITE_BACK_OPTIONS = [
  { id: 'apply', does: 'Write these changes to the live folder.' },
  { id: 'discard', does: 'Drop these changes; the live folder stays untouched.' },
] as const;
type WriteBackDecision = (typeof WRITE_BACK_OPTIONS)[number]['id'];

/**
 * The write-back decision recorded for a run waiting on one: `apply`, `discard`, or
 * undefined while none is recorded. The only reader of what resolves write-back.
 *
 * It reads the write-back attention wait's own answer and NEVER the run-wide
 * `approval_response`: a stale value from an earlier approval node must not apply the
 * overlay, and a bare `workflow resume` carries no decision.
 */
function recordedWriteBackDecision(
  metadata: Record<string, unknown>
): WriteBackDecision | undefined {
  if (metadata.pending_writeback === undefined) return undefined;
  const wait = readWorkflowWaitContext(metadata.wait);
  if (
    wait?.kind === 'attention' &&
    wait.owner === 'node' &&
    wait.nodeId === WRITEBACK_GATE_NODE_ID
  ) {
    const answer = wait.answer;
    if (answer === undefined || !('decision' in answer)) return undefined;
    return WRITE_BACK_OPTIONS.find(option => option.id === answer.decision)?.id;
  }
  // A run paused at the legacy `type:'writeback'` approval gate before write-back became
  // an attention wait still resolves through approve and reject. Issue 7494 removes this
  // branch with those verbs.
  const approval = isApprovalContext(metadata.approval) ? metadata.approval : undefined;
  if (approval?.type !== 'writeback') return undefined;
  if (approval.resolved === 'approved') return 'apply';
  if (approval.resolved === 'rejected') return 'discard';
  return undefined;
}

/**
 * The engine-level container write-back decision (Phase C). Runs after the last node
 * succeeds, and again on each resume (the DAG re-runs with every node skipped and lands
 * here). Returns:
 *  - pause receipt — the run waits at the write-back attention wait; suspension was
 *                  attempted.
 *  - `applied`   — the overlay diff landed on the live root (auto policy, or a resume
 *                  after the wait was answered apply).
 *  - `discarded` — the overlay was discarded (a resume after discard). Complete.
 *  - `skipped`   — empty diff; nothing to apply. Complete normally.
 *
 * Reaching here with no recorded decision (the resume operation refuses an unanswered
 * wait, so only an engine re-entry does) inspects the overlay again and raises a fresh
 * wait, so the live root is never touched without one.
 */
export async function runContainerWriteBackGate(
  deps: WorkflowDeps,
  platform: IWorkflowPlatform,
  conversationId: string,
  runId: string,
  containerCtx: ContainerRunContext,
  execContext: Extract<ExecutionContext, { kind: 'container' }>
): Promise<ContainerPauseReceipt | 'applied' | 'discarded' | 'skipped'> {
  const run = await deps.store.getWorkflowRun(runId);
  const meta = run?.metadata ?? {};
  // Idempotent re-entry: a resume after the decision already applied/discarded on a
  // prior invocation just completes (L2 — never re-pause a resolved decision). Return the
  // HONEST outcome (`writeback_outcome`) so a re-entered DISCARDED run isn't mislabeled
  // as applied.
  if (meta.writeback_resolved === true) {
    return meta.writeback_outcome === 'discarded' ? 'discarded' : 'applied';
  }

  const decision = recordedWriteBackDecision(meta);
  if (decision === 'apply') {
    return applyApprovedWriteBack(deps, platform, conversationId, runId, containerCtx);
  }
  if (decision === 'discard') {
    return discardWriteBack(deps, platform, conversationId, runId, containerCtx);
  }

  // No decision yet: inspect the overlay diff. A re-raised wait shows what this binary's
  // apply would do, never a summary an earlier pause or binary recorded.
  const finalize = await containerCtx.backend.finalize(containerCtx.envId);
  const summary = finalize.changeSummary;
  if (!finalize.requiresApproval || !summary) {
    getLog().info({ runId }, 'dag.writeback_empty_diff_skipped');
    return 'skipped';
  }

  // `auto` policy: apply without pausing (logged). For unattended workflows.
  if (containerCtx.writeBack === 'auto') {
    return autoApplyWriteBack(deps, platform, conversationId, runId, containerCtx);
  }

  // `approve` policy (default): suspend, then raise the write-back wait.
  return raiseWriteBackWait(
    deps,
    platform,
    conversationId,
    runId,
    containerCtx,
    execContext,
    summary
  );
}

async function applyApprovedWriteBack(
  deps: WorkflowDeps,
  platform: IWorkflowPlatform,
  conversationId: string,
  runId: string,
  containerCtx: ContainerRunContext
): Promise<'applied'> {
  // Retry-safe apply (R2-F4). CLAIM the apply atomically BEFORE mutating the live
  // root. Semantics:
  //  - `claimed` false ⇒ an earlier attempt took the claim and never recorded a
  //    resolution (a recorded one returns earlier, at the `writeback_resolved` check in
  //    `runContainerWriteBackGate`). It may have crashed before, during or after the
  //    copy, so the outcome is unknown. Fail the run without recording a resolution:
  //    `pending_writeback` stays unresolved, teardown preserves the volume, and the
  //    operator reconciles. Every later resume refuses the same way, so no path
  //    applies twice.
  //  - `claimed` true ⇒ we own the apply. On SUCCESS record `writeback_resolved`;
  //    on FAILURE release the claim so `workflow resume` can retry (H2), keep the
  //    volume, and rethrow so the run fails with the reconcile teardown message.
  const { claimed } = await deps.store.claimWriteback(runId);
  if (!claimed) {
    getLog().error({ runId, envId: containerCtx.envId }, 'dag.writeback_apply_outcome_unknown');
    throw new Error(
      'The write-back needs reconciliation: an earlier attempt claimed the apply to the ' +
        'live folder but never recorded that it finished, so the changes may be fully, ' +
        'partly or not applied. Archon will not apply them again. The container and ' +
        `overlay volume (env ${containerCtx.envId}) are preserved: compare the live folder ` +
        'with the overlay, apply any missing writes and deletions by hand, then run ' +
        `\`${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', runId)}\` to discard the overlay.`
    );
  }
  let applied;
  try {
    applied = await containerCtx.backend.applyChanges(containerCtx.envId);
  } catch (applyErr) {
    await deps.store.releaseWritebackClaim(runId).catch((relErr: unknown) => {
      getLog().error({ err: relErr as Error, runId }, 'dag.writeback_release_claim_failed');
    });
    throw applyErr;
  }
  await deps.store.updateWorkflowRun(runId, {
    metadata: { writeback_resolved: true, writeback_outcome: 'applied' },
  });
  emitContainerLifecycleEvent(deps, runId, 'writeback_applied', 'writeback_applied', undefined, {
    files_applied: applied.filesApplied,
    files_deleted: applied.filesDeleted,
  });
  await safeSendMessage(
    platform,
    conversationId,
    `✅ Applied to the live folder: ${applied.filesApplied} file(s) written, ${applied.filesDeleted} deleted.` +
      (applied.warnings.length > 0 ? `\n⚠️ ${applied.warnings.join('; ')}` : ''),
    { workflowId: runId }
  );
  return 'applied';
}

async function discardWriteBack(
  deps: WorkflowDeps,
  platform: IWorkflowPlatform,
  conversationId: string,
  runId: string,
  containerCtx: ContainerRunContext
): Promise<'discarded'> {
  await containerCtx.backend.discardChanges(containerCtx.envId);
  await deps.store.updateWorkflowRun(runId, {
    metadata: { writeback_resolved: true, writeback_outcome: 'discarded' },
  });
  emitContainerLifecycleEvent(deps, runId, 'writeback_discarded', 'writeback_discarded');
  await safeSendMessage(
    platform,
    conversationId,
    '🗑️ Changes discarded — the live folder was left untouched. (The run itself succeeded; artifacts remain.)',
    { workflowId: runId }
  );
  return 'discarded';
}

async function autoApplyWriteBack(
  deps: WorkflowDeps,
  platform: IWorkflowPlatform,
  conversationId: string,
  runId: string,
  containerCtx: ContainerRunContext
): Promise<'applied'> {
  // N1 — set the `pending_writeback` preserve marker BEFORE mutating the live root,
  // even in auto mode (which never pauses). If applyChanges throws partway, the run
  // fails with the marker set + unresolved, so the teardown PRESERVES the volume
  // (the un-applied remainder is recoverable) instead of destroying it. Cleared to
  // resolved on success so normal teardown cleanup proceeds. (No claim CAS here:
  // auto runs in one process; a resume of a failed auto run re-enters this first-
  // arrival path and re-applies idempotently.)
  await deps.store.updateWorkflowRun(runId, {
    metadata: { pending_writeback: { envId: containerCtx.envId } },
  });
  const applied = await containerCtx.backend.applyChanges(containerCtx.envId);
  await deps.store.updateWorkflowRun(runId, {
    metadata: { writeback_resolved: true, writeback_outcome: 'applied' },
  });
  emitContainerLifecycleEvent(deps, runId, 'writeback_applied', 'writeback_applied', undefined, {
    files_applied: applied.filesApplied,
    files_deleted: applied.filesDeleted,
    auto: true,
  });
  await safeSendMessage(
    platform,
    conversationId,
    `✅ Auto-applied ${applied.filesApplied} file(s) to the live folder (${applied.filesDeleted} deleted). ` +
      '(`container.write_back: auto` — no approval gate.)',
    { workflowId: runId }
  );
  getLog().info({ runId, filesApplied: applied.filesApplied }, 'dag.writeback_auto_applied');
  return 'applied';
}

/**
 * Raise the write-back attention wait: a `select` wait owned by the synthetic
 * `__writeback__` node, whose message is the change summary and whose options are
 * `apply` and `discard`. The resume that follows the answer carries it out.
 *
 * `pending_writeback` is written first, the ordering `autoApplyWriteBack` uses. A run is
 * therefore never paused for write-back without it, and a crash between the two writes
 * leaves a running run whose teardown preserves the volume (`hasUnresolvedWriteback`)
 * and whose resume raises the wait again. A lost pause throws: it must never fall
 * through toward completion and teardown.
 */
async function raiseWriteBackWait(
  deps: WorkflowDeps,
  platform: IWorkflowPlatform,
  conversationId: string,
  runId: string,
  containerCtx: ContainerRunContext,
  execContext: Extract<ExecutionContext, { kind: 'container' }>,
  summary: OverlayChangeSummary
): Promise<ContainerPauseReceipt> {
  await deps.store.updateWorkflowRun(runId, {
    metadata: { pending_writeback: { envId: containerCtx.envId } },
  });
  const wait: WorkflowAttentionWaitContext = {
    owner: 'node',
    nodeId: WRITEBACK_GATE_NODE_ID,
    kind: 'attention',
    form: 'select',
    options: WRITE_BACK_OPTIONS.map(option => ({ ...option })),
    pauseId: randomUUID(),
    waitingSince: new Date().toISOString(),
    message: renderWriteBackSummary(summary),
  };
  const outcome = await suspendContainerForPause(containerCtx);
  const boundary: ContainerPauseBoundary = {};
  const receipt = await publishContainerPause(
    runId,
    boundary,
    async () => {
      // A run stopped from outside keeps that transition; no receipt is recorded, and the
      // missing receipt below fails the run closed rather than falling through to teardown.
      const paused = await pauseWaitRespectingExternalTransition(
        deps,
        runId,
        wait,
        { kind: 'started', stepName: WRITEBACK_GATE_NODE_ID },
        boundary
      );
      if (!paused) return;
      emitContainerLifecycleEvent(
        deps,
        runId,
        'writeback_requested',
        'writeback_requested',
        undefined,
        { total_count: summary.totalCount }
      );
      await sendPauseNotice(
        deps,
        platform,
        conversationId,
        runId,
        WRITEBACK_GATE_NODE_ID,
        attentionOccurrence(wait),
        WRITEBACK_GATE_NODE_ID,
        attentionNotification(platform, runId, wait)
      );
    },
    async () => {
      await recordContainerSuspendWarning(deps, runId, outcome);
      await reportContainerSuspension(
        deps,
        platform,
        conversationId,
        containerCtx,
        execContext,
        runId,
        outcome
      );
    }
  );
  if (receipt === undefined) throw new Error(`Write-back wait for run ${runId} did not pause`);
  return receipt;
}

/**
 * Announce a run's live container in all three logging layers. A resume (the caller
 * rediscovered and restarted the container) announces `container_resumed` rather than
 * `container_created`, so the timeline is honest.
 */
export async function announceContainerRun(
  deps: WorkflowDeps,
  platform: IWorkflowPlatform,
  conversationId: string,
  runId: string,
  execContext: Extract<ExecutionContext, { kind: 'container' }>,
  containerCtx: ContainerRunContext | undefined,
  isResume: boolean
): Promise<void> {
  // H4 — native overlay mode grants CAP_SYS_ADMIN, so an adversarial in-container
  // agent can remount the read-only lower read-write and bypass the write-back
  // gate. Warn LOUDLY at run start (console/platform + the lifecycle event) so the
  // operator knows the isolation is accident-protection, not a hostile-agent
  // sandbox, in this mode. Warning-only in v1 (see SECURITY.md).
  const nativeOverlay = containerCtx?.overlayMode === 'native';
  emitContainerLifecycleEvent(
    deps,
    runId,
    isResume ? 'resumed' : 'created',
    isResume ? 'container_resumed' : 'container_created',
    execContext.containerId,
    nativeOverlay ? { overlayMode: 'native', gateBypassable: true } : {}
  );

  if (nativeOverlay) {
    await safeSendMessage(
      platform,
      conversationId,
      '⚠️ Container is running in NATIVE overlay mode (CAP_SYS_ADMIN). An adversarial ' +
        'agent could bypass the write-back review by remounting the project root — treat ' +
        'this run as accident-protection, not a sandbox against hostile code. (See SECURITY.md.)',
      { workflowId: runId }
    );
    getLog().warn({ workflowRunId: runId }, 'dag.container_native_mode_gate_bypassable');
  }
}
