import type { WorkflowHost } from '@archon/core/workflows/host-store';
import * as conversationDb from '@archon/core/db/conversations';
import { resumeWorkflowContinuation } from '@archon/core/workflows/continuation-host';
import {
  unverifiableSourceGuidance,
  type ContinuationAdmission,
} from '@archon/core/workflows/continuation-resume';
import { runWakePass, type WakePass } from '@archon/core/workflows/wake-pass';
import { recordWakePass, WAKE_PASS_INTERVAL_MS } from '@archon/core/workflows/wake-last-pass';
import { createLogger } from '@archon/paths';
import { TerminalStatusWriteError } from '@archon/workflows/terminal-status-write';
import type { RerunRequest } from '@archon/workflows/schemas/run-rerun';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { ResumeRequestCursor } from '@archon/workflows/store';
import type { ResumeRefusal } from '@archon/core/operations/workflow-operations';
import type { RunOperationDeps } from '@archon/core/operations/run-operations';
import {
  notContinuableOnServer,
  resumeStateRefusal,
} from '@archon/core/operations/run-resume-refusal';
import { createSqlWorkflowHost } from '@archon/core/workflows/sql-host';
import { checkedResumeCursor } from '@archon/workflows/store';
import type { WebAdapter } from '../adapters/web';
import { deliverSettled } from '@archon/core/workflows/run-settled-delivery';
import {
  followInParent,
  runDelivery,
  runDeliveryTarget,
  type RunDeliveryDestination,
  type RunDeliveryPlatforms,
  type RunDeliveryResolver,
  type RunDeliveryTarget,
} from './run-delivery';

const log = createLogger('workflow-resume-service');
let continuationScheduler: ReturnType<typeof setInterval> | undefined;
let scanInProgress = false;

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
  target: RunDeliveryTarget = { kind: 'headless' },
  cursor?: ResumeRequestCursor,
  rerun?: RerunRequest
): Promise<ServerResumeOutcome> {
  const resolveTarget = async () => target;
  const admission = await admitFromServer(host, run, resolveTarget, cursor, actorUserId, rerun);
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

/** The Web chat the run was started from, told when it resumes; none for any other start. */
async function startingWebChat(
  run: Pick<WorkflowRun, 'parent_conversation_id'>
): Promise<string | undefined> {
  // Every CLI-launched run (#2008).
  if (!run.parent_conversation_id) return undefined;
  const parent = await conversationDb.getConversationById(run.parent_conversation_id);
  return parent?.platform_type === 'web'
    ? (parent.platform_conversation_id ?? undefined)
    : undefined;
}

/**
 * How this server continues a resume the `runResume` operation admitted: on its own host, in
 * the conversation the run came from on any platform this server hosts (Web chat is told it
 * resumed), or headless for a run with no conversation. A run whose platform this server does
 * not host is not continued here; its refusal names the CLI on the host that runs it.
 */
export function serverContinueRun(
  platforms: RunDeliveryPlatforms,
  webAdapter: Pick<WebAdapter, 'sendMessage'>
): RunOperationDeps['continueRun'] {
  return async (run, actor, rerun) => {
    const host = createSqlWorkflowHost();
    // Child worktrees belong to whoever resumed; credentials stay those of the run's starter.
    const outcome = await resumeWorkflowRunFromServer(
      host,
      run,
      actor.kind === 'user' ? actor.userId : undefined,
      await runDeliveryTarget(host.records.conversations, run, platforms),
      checkedResumeCursor(run),
      rerun
    );
    if (outcome.kind === 'refused')
      return { ok: false, refusal: resumeStateRefusal(outcome.refusal) };
    if (outcome.kind === 'unavailable')
      return { ok: false, refusal: notContinuableOnServer(run.id, outcome.reason) };
    log.info({ runId: run.id, workflowName: run.workflow_name }, 'workflow_run_resumed');
    const webChat = await startingWebChat(run);
    if (webChat !== undefined) {
      // The run continues whether or not its chat can be told.
      await webAdapter
        .sendMessage(webChat, `▶️ **Resuming** workflow \`${run.workflow_name}\`.`, {
          category: 'workflow_dispatch_status',
          segment: 'new',
        })
        .catch((err: unknown) => {
          log.warn({ err, runId: run.id }, 'workflow_run_resume_notice_failed');
        });
    }
    return { ok: true };
  };
}

async function admitFromServer(
  host: WorkflowHost,
  run: WorkflowRun,
  resolveTarget: RunDeliveryResolver,
  cursor?: ResumeRequestCursor,
  actorUserId?: string,
  rerun?: RerunRequest
): Promise<ContinuationAdmission> {
  let destination: RunDeliveryDestination | undefined;
  let finishConversation: (() => Promise<void>) | undefined;
  const admission = await resumeWorkflowContinuation(
    host,
    run.id,
    async freshRun => {
      const delivery = await runDelivery(
        host,
        freshRun,
        await resolveTarget(freshRun),
        freshRun.id
      );
      if (delivery.kind === 'unavailable') return delivery;
      destination = delivery.destination;
      return {
        kind: 'ready',
        platform: delivery.platform,
        conversationId: delivery.conversationId,
        onAccepted: async () => {
          finishConversation = await followInParent(destination);
        },
      };
    },
    cursor,
    actorUserId,
    { rerun }
  );
  if (admission.kind === 'unavailable' && !admission.sourceError) {
    log.warn(
      { runId: run.id, reason: admission.reason },
      'workflow_resume_destination_unavailable'
    );
  }
  if (admission.kind === 'accepted') {
    const resumableRun = admission.run;
    void deliverSettled(host.deps.store, admission.settled, () => ({
      run: resumableRun,
      destination,
    }))
      .catch((error: unknown) => {
        // A run whose terminal status could not be written is NOT an ordinary failure:
        // its row still reads `running`, and `listDueWorkflowContinuations` only selects
        // paused/failed rows, so nothing will revisit it. Marking it failed here would
        // use the write channel that just failed — either it fails again, or it succeeds
        // and buries the real error under a generic "headless resume failed". Escalate
        // under its own tag instead and leave the row for an operator to resolve.
        log.error(
          {
            err: error as Error,
            runId: resumableRun.id,
            workflowName: resumableRun.workflow_name,
          },
          error instanceof TerminalStatusWriteError
            ? 'workflow_resume_headless_terminal_write_failed'
            : 'workflow_resume_headless_execute_failed'
        );
      })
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
  /** Make a wake pass (`runWakePass`) on each tick. Absent under `archon serve --no-wake`: this server then continues no run and writes no watch waker record. */
  wake?: { host: WorkflowHost; resolveDestination?: RunDeliveryResolver };
  /** The server's other per-tick work, which runs whether or not this server wakes. */
  onTick?: () => void;
}

/** What went wrong in a pass's continuations, as its record says it. */
function scanErrors(scan: WakePass['scan']): string[] {
  if ('error' in scan) {
    const { error } = scan;
    log.error({ err: error }, 'workflow_continuation_scan_failed');
    return [error instanceof Error ? error.message : String(error)];
  }
  return scan.outcomes.some(
    outcome => outcome.kind === 'failed' || outcome.deferError !== undefined
  )
    ? ['a continuation failed; archon workflow runs shows which']
    : [];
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
      void runWakePass(wake.host.deps.store, new Date(), (run, cursor) =>
        admitFromServer(
          wake.host,
          run,
          wake.resolveDestination ?? (async () => ({ kind: 'headless' })),
          cursor
        )
      )
        // The record that tells every reader a waker passes (`wakerStanding`).
        .then(pass => {
          const errors = [...pass.expiryErrors, ...scanErrors(pass.scan)];
          return recordWakePass('watch', errors.length === 0, errors);
        })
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
