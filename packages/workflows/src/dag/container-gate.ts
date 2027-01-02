/**
 * Container run lifecycle: the lifecycle events, suspend-on-pause, the engine-level
 * write-back decision that runs after the last node before a container run completes,
 * and what happens to the container when the run ends (`releaseRunContainer`).
 */
import { randomUUID } from 'node:crypto';
import {
  pauseWaitRespectingExternalTransition,
  sendPauseNotice,
  publishContainerPause,
  type ContainerPauseBoundary,
  type ContainerPauseReceipt,
} from './pause';
import type { ExecutionContext } from '@archon/provider-contract';
import {
  WRITEBACK_GATE_NODE_ID,
  WriteBackApplyUncertainError,
  WriteBackDriftError,
  type ContainerRunContext,
  type OverlayChangeSummary,
} from '../container-context';
import {
  readWorkflowWaitContext,
  type WorkflowAttentionWaitContext,
  type WorkflowRun,
} from '../schemas/workflow-run';
import { attentionNotification } from './nodes/wait/wait';
import { getWorkflowEventEmitter } from '../event-emitter';
import { safeSendMessage } from '../platform-messages';
import { getLog } from './log';
import { isTerminalRunStatus } from '../schemas/run-status';
import {
  spellRunCommand,
  CLI_WORKFLOW_SURFACE,
  type IWorkflowPlatform,
  type WorkflowDeps,
} from '../deps';

/**
 * Emit + persist a container-lifecycle event (fire-and-forget DB write), so the
 * create/stop/resume/write-back phases surface in all three logging layers.
 */
function emitContainerLifecycleEvent(
  deps: Pick<WorkflowDeps, 'store'>,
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
export async function suspendContainer(
  containerCtx: Pick<ContainerRunContext, 'envId' | 'backend'>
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
  deps: Pick<WorkflowDeps, 'store'>,
  runId: string,
  outcome: ContainerSuspendOutcome
): Promise<void> {
  if (outcome.stopped) return;
  const err = outcome.error;
  await recordCleanupWarning(
    deps,
    runId,
    `Isolation container could not be stopped: ${err instanceof Error ? err.message : String(err)}`
  );
}

/** The run's record of a container it could not stop or remove. */
async function recordCleanupWarning(
  deps: Pick<WorkflowDeps, 'store'>,
  runId: string,
  warning: string
): Promise<void> {
  await deps.store
    .createWorkflowEvent({
      workflow_run_id: runId,
      event_type: 'workflow_cleanup_warning',
      step_name: 'container',
      data: { warnings: [warning] },
    })
    .catch((persistError: unknown) => {
      getLog().error({ err: persistError, runId }, 'dag.container_cleanup_warning_persist_failed');
    });
}

/**
 * Sanitize an AGENT-CONTROLLED path or symlink target before it reaches the wait's message
 * (R2-F3): the container agent chooses these, so a control char could forge a line and
 * Markdown could forge formatting. Every control char becomes `?` and the result is wrapped
 * in inline code with its backticks escaped, so it renders literally; truncated so one entry
 * cannot dominate the message.
 */
function sanitizeGateText(value: string): string {
  // Matches control characters on purpose, to neutralize them.
  const noControl = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');
  const capped = noControl.length > 300 ? `${noControl.slice(0, 300)}…` : noControl;
  return `\`${capped.replace(/`/g, "'")}\``;
}

/** Why a wait is raised again: the reviewed state changed, or the answer cannot be tied to one. */
type ReopenReason = 'drift' | 'legacy';

/** Render the write-back change summary and what each answer does, for the wait's message. */
function renderWriteBackSummary(summary: OverlayChangeSummary, reason?: ReopenReason): string {
  const { added, modified, deleted, symlinks, skipped, totalCount, truncated } = summary;
  // The approver sees exactly what apply will do (M1): files by kind, symlinks as
  // `path -> target`, the entries apply will skip among them, every path sanitized (R2-F3).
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
  if (reason !== undefined)
    lines.push(
      '',
      reason === 'drift'
        ? 'The live folder changed after the previous review, so nothing was applied. Review this current summary and answer again.'
        : 'The previous answer cannot be tied to the state it approved, so nothing was applied. Review this current summary and answer again.'
    );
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
 * The write-back decision recorded for a run waiting on one: `apply`, `discard`, or undefined
 * while none is recorded. It reads the write-back attention wait's own answer, so a bare
 * `workflow resume` carries no decision.
 */
function recordedWriteBackDecision(
  metadata: Record<string, unknown>
): WriteBackDecision | undefined {
  if (metadata.pending_writeback === undefined) return undefined;
  const wait = readWorkflowWaitContext(metadata.wait);
  if (wait?.kind !== 'attention' || wait.owner !== 'node' || wait.nodeId !== WRITEBACK_GATE_NODE_ID)
    return undefined;
  const answer = wait.answer;
  if (answer === undefined || !('decision' in answer)) return undefined;
  return WRITE_BACK_OPTIONS.find(option => option.id === answer.decision)?.id;
}

/**
 * The engine-level container write-back decision (Phase C): run after the last node succeeds,
 * and again on each resume. Returns a pause receipt (the run waits at the write-back
 * attention wait), `applied` (the diff landed on the live root: auto policy, or a resume
 * after an apply answer), `discarded` (a resume after discard) or `skipped` (nothing to
 * apply; complete normally).
 *
 * No recorded decision inspects the overlay again and raises a fresh wait, so the live root is
 * never touched without one. An engine re-entry reaches that, and so does an operator's resume
 * that does finished steps again while the run waits here; any other resume refuses an
 * unanswered wait.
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
  // prior invocation just completes (L2), returning the honest `writeback_outcome` so a
  // re-entered DISCARDED run is not mislabeled as applied.
  if (meta.writeback_resolved === true) {
    return meta.writeback_outcome === 'discarded' ? 'discarded' : 'applied';
  }

  // A held claim, or an apply that failed once its helper had started, may already have written
  // to the live folder: every path refuses, since nothing may retry it or discard the overlay.
  const pending = meta.pending_writeback as { writeAttempted?: unknown } | undefined;
  if (meta.writeback_apply_claimed === true || pending?.writeAttempted === true)
    refuseHeldWriteBackClaim(runId, containerCtx.envId);

  const decision = recordedWriteBackDecision(meta);
  if (decision === 'apply') {
    const approved = approvedWriteBack(meta);
    if ('reason' in approved)
      return reviewWriteBack(
        deps,
        platform,
        conversationId,
        runId,
        containerCtx,
        execContext,
        approved.reason
      );
    return applyApprovedWriteBack(
      deps,
      platform,
      conversationId,
      runId,
      containerCtx,
      execContext,
      approved.reviewDigest,
      approved.pending
    );
  }
  if (decision === 'discard') {
    return discardWriteBack(deps, platform, conversationId, runId, containerCtx);
  }

  // No decision yet: inspect the overlay diff. A re-raised wait shows what this binary's
  // apply would do, never a summary an earlier pause or binary recorded.
  return inspectAndRaiseWriteBack(deps, platform, conversationId, runId, containerCtx, execContext);
}

/** What an operator does by hand once an apply may have written: the tail both refusals share. */
function reconciliationSteps(runId: string, envId: string): string {
  return (
    `The container and overlay volume (env ${envId}) are preserved: compare the live folder ` +
    'with the overlay, apply any missing writes and deletions by hand, then run ' +
    `\`${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', runId)}\` to discard the overlay.`
  );
}

/** Log and refuse a claim held without a resolution: the earlier apply's outcome is unknown. */
function refuseHeldWriteBackClaim(runId: string, envId: string): never {
  getLog().error({ runId, envId }, 'dag.writeback_apply_outcome_unknown');
  throw new Error(
    'The write-back needs reconciliation: an earlier attempt claimed the apply to the live ' +
      'folder but never recorded that it finished, so the changes may be fully, partly or not ' +
      `applied. Archon will not apply them again. ${reconciliationSteps(runId, envId)}`
  );
}

/** The digest an `apply` answer may carry out, or why it may not. */
function approvedWriteBack(
  meta: Record<string, unknown>
): { reviewDigest: string; pending: Record<string, unknown> } | { reason: ReopenReason } {
  const pending = meta.pending_writeback as Record<string, unknown> | undefined;
  const reviewDigest = typeof pending?.reviewDigest === 'string' ? pending.reviewDigest : undefined;
  const reviewedPauseId = typeof pending?.pauseId === 'string' ? pending.pauseId : undefined;
  if (reviewDigest === undefined || reviewedPauseId === undefined) return { reason: 'legacy' };
  const answered = readWorkflowWaitContext(meta.wait);
  return answered?.kind === 'attention' && answered.pauseId === reviewedPauseId
    ? { reviewDigest, pending: pending ?? {} }
    : { reason: 'drift' };
}

/** Inspect with no decision recorded: `auto` applies without pausing; `approve` raises the wait. */
async function inspectAndRaiseWriteBack(
  deps: WorkflowDeps,
  platform: IWorkflowPlatform,
  conversationId: string,
  runId: string,
  containerCtx: ContainerRunContext,
  execContext: Extract<ExecutionContext, { kind: 'container' }>
): Promise<ContainerPauseReceipt | 'applied' | 'skipped'> {
  // Preserved before the first inspection: a failed one must not let teardown destroy it, and a
  // partial `auto` apply keeps the volume for the resume that re-applies idempotently.
  await deps.store.updateWorkflowRun(runId, {
    metadata: { pending_writeback: { envId: containerCtx.envId } },
  });
  // `auto` policy: apply without pausing (logged). For unattended workflows.
  if (containerCtx.writeBack === 'auto') {
    const finalize = await containerCtx.backend.finalize(containerCtx.envId);
    if (!finalize.requiresApproval || !finalize.changeSummary) {
      getLog().info({ runId }, 'dag.writeback_empty_diff_skipped');
      await deps.store.updateWorkflowRun(runId, { metadata: { pending_writeback: null } });
      return 'skipped';
    }
    return autoApplyWriteBack(deps, platform, conversationId, runId, containerCtx);
  }

  // `approve` policy (default): suspend, then raise the write-back wait bound to a digest.
  return reviewWriteBack(deps, platform, conversationId, runId, containerCtx, execContext);
}

async function applyApprovedWriteBack(
  deps: WorkflowDeps,
  platform: IWorkflowPlatform,
  conversationId: string,
  runId: string,
  containerCtx: ContainerRunContext,
  execContext: Extract<ExecutionContext, { kind: 'container' }>,
  reviewDigest: string,
  pending: Record<string, unknown>
): Promise<'applied' | 'skipped' | ContainerPauseReceipt> {
  // Retry-safe apply (R2-F4): CLAIM the apply atomically before mutating the live root.
  // `claimed` false ⇒ an earlier attempt took it and never recorded a resolution, so its
  // outcome is unknown: refuse, keep the volume, let the operator reconcile. `claimed` true ⇒
  // we own it: record `writeback_resolved` on success, release the claim on a provably empty one.
  const { claimed } = await deps.store.claimWriteback(runId);
  if (!claimed) refuseHeldWriteBackClaim(runId, containerCtx.envId);
  let applied;
  try {
    applied = await containerCtx.backend.applyChanges(containerCtx.envId, reviewDigest);
  } catch (applyErr) {
    if (applyErr instanceof WriteBackApplyUncertainError) {
      // The helper had started, so the live folder may hold part of the diff: record that an
      // attempt may have written, keep the claim, and refuse rather than retry or reopen.
      getLog().error({ err: applyErr, runId }, 'dag.writeback_apply_uncertain');
      // Built before the record, so a failed write does not lose what the helper reported.
      const refusal = new Error(
        `${applyErr.message} The write-back needs reconciliation and Archon will not apply it ` +
          `again. ${reconciliationSteps(runId, containerCtx.envId)}`,
        { cause: applyErr }
      );
      await deps.store.updateWorkflowRun(runId, {
        metadata: {
          pending_writeback: { ...pending, envId: containerCtx.envId, writeAttempted: true },
        },
      });
      throw refusal;
    }
    await deps.store.releaseWritebackClaim(runId).catch((relErr: unknown) => {
      getLog().error({ err: relErr as Error, runId }, 'dag.writeback_release_claim_failed');
    });
    if (applyErr instanceof WriteBackDriftError) {
      getLog().warn({ runId, envId: containerCtx.envId }, 'dag.writeback_review_drifted');
      // Nothing was written, so a release that failed must not leave a claim that reads as an
      // unknown outcome: clear it here, before the re-inspection that may itself fail.
      await deps.store.updateWorkflowRun(runId, { metadata: { writeback_apply_claimed: null } });
      return reviewWriteBack(
        deps,
        platform,
        conversationId,
        runId,
        containerCtx,
        execContext,
        'drift'
      );
    }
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

/**
 * Inspect the overlay for an approval and ask for a decision bound to what it finds: the first
 * review, and the reopen after an apply refused. An empty inspection resolves the write-back.
 */
async function reviewWriteBack(
  deps: WorkflowDeps,
  platform: IWorkflowPlatform,
  conversationId: string,
  runId: string,
  containerCtx: ContainerRunContext,
  execContext: Extract<ExecutionContext, { kind: 'container' }>,
  reason?: ReopenReason
): Promise<ContainerPauseReceipt | 'skipped'> {
  const reviewed = await containerCtx.backend.finalizeForApproval(containerCtx.envId);
  if (!reviewed.requiresApproval || !reviewed.changeSummary) {
    // Nothing is left to apply, so the write-back resolves as an empty diff does: no overlay is
    // kept that no decision can clear.
    if (reason === undefined) getLog().info({ runId }, 'dag.writeback_empty_diff_skipped');
    else
      getLog().info({ runId, envId: containerCtx.envId, reason }, 'dag.writeback_noop_after_drift');
    await deps.store.updateWorkflowRun(runId, { metadata: { pending_writeback: null } });
    return 'skipped';
  }
  return raiseWriteBackWait(
    deps,
    platform,
    conversationId,
    runId,
    containerCtx,
    execContext,
    reviewed.changeSummary,
    reviewed.reviewDigest,
    reason
  );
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
      '(`container.write_back: auto`: applied without asking.)',
    { workflowId: runId }
  );
  getLog().info({ runId, filesApplied: applied.filesApplied }, 'dag.writeback_auto_applied');
  return 'applied';
}

/**
 * Raise the write-back attention wait: a `select` wait owned by the synthetic `__writeback__`
 * node, whose message is the change summary and whose options are `apply` and `discard`; the
 * resume that follows the answer carries it out.
 *
 * `pending_writeback` was written before the first inspection, so a crash between the two writes
 * leaves a running run whose teardown preserves the volume and whose resume raises the wait
 * again. A lost pause throws; the digest is recorded with the `pauseId` of the wait that shows
 * it, so an answer applies only what that pause reviewed.
 */
async function raiseWriteBackWait(
  deps: WorkflowDeps,
  platform: IWorkflowPlatform,
  conversationId: string,
  runId: string,
  containerCtx: ContainerRunContext,
  execContext: Extract<ExecutionContext, { kind: 'container' }>,
  summary: OverlayChangeSummary,
  reviewDigest: string,
  reason?: ReopenReason
): Promise<ContainerPauseReceipt> {
  const pauseId = randomUUID();
  // A wait means no apply is outstanding, so it clears a claim a drift refusal left behind.
  await deps.store.updateWorkflowRun(runId, {
    metadata: {
      pending_writeback: { envId: containerCtx.envId, reviewDigest, pauseId },
      writeback_apply_claimed: null,
    },
  });
  const wait: WorkflowAttentionWaitContext & { pauseId: string } = {
    owner: 'node',
    nodeId: WRITEBACK_GATE_NODE_ID,
    kind: 'attention',
    form: 'select',
    options: WRITE_BACK_OPTIONS.map(option => ({ ...option })),
    pauseId,
    waitingSince: new Date().toISOString(),
    message: renderWriteBackSummary(summary, reason),
  };
  const outcome = await suspendContainer(containerCtx);
  const boundary: ContainerPauseBoundary = {};
  const receipt = await publishContainerPause(
    runId,
    boundary,
    async () => {
      // A run stopped from outside keeps that transition, and the missing receipt below fails
      // the run closed rather than falling through to teardown.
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
        { total_count: summary.totalCount, ...(reason ? { reopened: true } : {}) }
      );
      await sendPauseNotice(
        deps,
        platform,
        conversationId,
        runId,
        WRITEBACK_GATE_NODE_ID,
        wait.pauseId,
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
 * Announce a run's live container in all three logging layers; a resume announces
 * `container_resumed` rather than `container_created`, so the timeline is honest.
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
  // H4 — native overlay mode grants CAP_SYS_ADMIN, so an adversarial in-container agent can
  // remount the read-only lower read-write and bypass the gate: warn LOUDLY at run start
  // that this mode is accident-protection, not a hostile-agent sandbox (warning-only in v1).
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

/**
 * H2: a container run has an UNRESOLVED write-back when its overlay may hold unapplied work
 * (`pending_writeback`, written before the first inspection) that was never applied or discarded
 * (`writeback_resolved !== true`): a failed or partial apply, or an unknown outcome. Teardown
 * keeps the container and volume then, since the overlay may be the only copy of the changes.
 */
export function hasUnresolvedWriteback(metadata: Record<string, unknown> | undefined): boolean {
  if (!metadata) return false;
  return metadata.pending_writeback !== undefined && metadata.writeback_resolved !== true;
}

/**
 * How long teardown waits before each retry of a failed removal: cleanup of an ended run's
 * data, so a timer is safe; a daemon blip or a volume in use usually clears in seconds.
 */
export const CONTAINER_TEARDOWN_RETRY_DELAYS_MS = [1_000, 4_000] as const;

/** The end about to be written for a run, or `if-ended` to act on the end it already has. */
export type ContainerRunEnd = 'completed' | 'failed' | 'cancelled' | 'if-ended';

/** What one execution has done with its container so far; a failed stop or removal counts. */
type ContainerRelease = 'left' | 'stopped' | 'removed';

/**
 * What the end of `run` does with its container. A completed or cancelled run's container and
 * volume are removed. A failed run's container is stopped and kept with its volume, because a
 * resume continues in it and `abandon` removes it; so is one whose write-back never resolved.
 * A run that fails while still `pending` did no work, so its container is removed. It is left
 * alone while the run is paused (the pause stopped it) and while an `if-ended` run is not
 * terminal. An end the row already has wins over the one about to be written, which will lose.
 */
function containerAtEnd(run: WorkflowRun, ending: ContainerRunEnd): ContainerRelease {
  const end = isTerminalRunStatus(run.status) ? run.status : ending;
  if (run.status === 'paused' || end === 'if-ended') return 'left';
  if (hasUnresolvedWriteback(run.metadata)) return 'stopped';
  return end === 'failed' && run.status !== 'pending' ? 'stopped' : 'removed';
}

/**
 * Settle a container run's container when the run ends (`containerAtEnd`): before each terminal
 * write of the run it executes, on exit for a run another writer ended (`if-ended`), and when a
 * start or a resume fails before the engine has the container. One whose run cannot be read is
 * left alone (fail closed).
 *
 * It never throws, so the terminal write still happens and the run keeps its own outcome.
 * `done` is what an earlier call of this execution did: a stop is not repeated, but a removal
 * can follow it.
 */
export async function releaseRunContainer(
  deps: Pick<WorkflowDeps, 'store'>,
  runId: string,
  containerCtx: Pick<ContainerRunContext, 'envId' | 'backend'>,
  ending: ContainerRunEnd,
  done: ContainerRelease = 'left'
): Promise<ContainerRelease> {
  if (done === 'removed') return done;
  const { envId } = containerCtx;
  const run = await deps.store.getWorkflowRun(runId).catch((err: unknown) => {
    getLog().error({ err, envId, workflowRunId: runId }, 'workflow.teardown_run_lookup_failed');
    return null;
  });
  const release = run ? containerAtEnd(run, ending) : 'left';
  if (release === 'left' || release === done) return done;
  if (release === 'removed') await removeContainer(deps, runId, containerCtx);
  else {
    const outcome = await suspendContainer(containerCtx);
    if (outcome.stopped) emitContainerLifecycleEvent(deps, runId, 'stopped', 'container_stopped');
    await recordContainerSuspendWarning(deps, runId, outcome);
  }
  return release;
}

/**
 * Remove a container and its volume. A failed removal is retried with backoff, then left
 * recorded as `container_leaked` on the environment and a warning on the run.
 */
async function removeContainer(
  deps: Pick<WorkflowDeps, 'store'>,
  runId: string,
  { envId, backend }: Pick<ContainerRunContext, 'envId' | 'backend'>
): Promise<void> {
  for (const delayMs of [...CONTAINER_TEARDOWN_RETRY_DELAYS_MS, undefined]) {
    try {
      await backend.destroy(envId);
      emitContainerLifecycleEvent(deps, runId, 'destroyed', 'container_destroyed');
      return;
    } catch (err) {
      getLog().error({ err, envId, workflowRunId: runId }, 'workflow.container_destroy_failed');
      if (delayMs === undefined) {
        const warning =
          `Could not remove the run's isolation container and volume: ${err instanceof Error ? err.message : String(err)}. ` +
          `Attention lists it as a leaked container; retry the removal with \`${spellRunCommand(CLI_WORKFLOW_SURFACE, 'release-container', runId)}\`.`;
        await recordCleanupWarning(deps, runId, warning);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
}

/**
 * The executor's deps for a container run: the run settles its container before each
 * terminal write of its own row (`releaseRunContainer`), so a reader that sees the run
 * completed or cancelled never finds its container still there, and a resume of a failed run
 * never meets a stop in progress, whichever process drained it. Only the three methods that
 * commit a run's terminal status are wrapped, and only for this run's id: a child run's writes
 * pass straight through. The executor's exit settles it for a run another writer ended (a
 * fan-out cancel) once its status reads terminal. The calls of one execution run in turn and
 * share what was done.
 *
 * A container run always executes a pre-created row (the start drain and resume both pass
 * one), which is how its id is known before any write that could end it.
 */
export function withContainerRelease(
  deps: WorkflowDeps,
  container: ContainerRunContext | undefined,
  runId: string | undefined
): { deps: WorkflowDeps; releaseContainerIfEnded?: () => Promise<void> } {
  if (!container) return { deps };
  if (runId === undefined)
    throw new Error('A container run must execute a pre-created run row; none was supplied.');
  let released: Promise<ContainerRelease> = Promise.resolve('left');
  const release = async (ending: ContainerRunEnd): Promise<void> => {
    released = released.then(done => releaseRunContainer(deps, runId, container, ending, done));
    await released;
  };
  const { store } = deps;
  return {
    deps: {
      ...deps,
      store: {
        ...store,
        completeWorkflowRun: async (...args) => {
          if (args[0] === runId) await release('completed');
          return store.completeWorkflowRun(...args);
        },
        failWorkflowRun: async (...args) => {
          if (args[0] === runId) await release('failed');
          return store.failWorkflowRun(...args);
        },
        cancelWorkflowRun: async (...args) => {
          if (args[0] === runId) await release('cancelled');
          return store.cancelWorkflowRun(...args);
        },
      },
    },
    releaseContainerIfEnded: () => release('if-ended'),
  };
}
