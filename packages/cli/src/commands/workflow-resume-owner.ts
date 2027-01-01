import {
  notContinuableOnCli,
  resumeStateRefusal,
} from '@archon/core/operations/run-resume-refusal';
import type { RunContinuation } from '@archon/core/operations/run-resume-refusal';
import { readParentRecord } from '@archon/workflows/item-of-run';
import { resumeWorkflowContinuation } from '@archon/core/workflows/continuation-host';
import {
  wakeContinuation,
  type ContinuationAdmission,
} from '@archon/core/workflows/continuation-resume';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { checkedResumeCursor, type ResumeRequestCursor } from '@archon/workflows/store';
import { CLIAdapter } from '../adapters/cli-adapter';
import { takeDetachedRunOwnership } from '../utils/detached-run-control';
import { registerOwnedRunTermination } from '../utils/owned-run-termination';
import { runHistory } from './workflow-run-history';
import { presentRunResult, showRunProgress } from './workflow-run-output';
import {
  awaitDurableWaitDeadline,
  reportTakenOver,
  takenOver,
  type PendingWaitContinuation,
} from './workflow-wait-continuation';

/**
 * Own `run`, which is outside a container, in this process until it ends or needs someone:
 * resume it through the path the server and a wake pass take (`resumeWorkflowContinuation`),
 * report it here, and wake it again when it pauses on a time, event or usage-limit wait.
 *
 * That last part lets a CLI-only install finish a wait without `archon serve`. The pause is an
 * ordinary one: the row stays `paused` and no process holds the run while it waits, so another
 * waker can take it, and this process then says so and stops.
 *
 * `answer` hears `ok` once the engine admitted the first resume, or why it was refused. It is
 * called outside the admission, where its failure cannot fail the run.
 */
export async function ownResumedRun(
  host: WorkflowHost,
  run: WorkflowRun,
  answer: ((outcome: RunContinuation) => void) | undefined
): Promise<void> {
  const detachedProcessOwner = await takeDetachedRunOwnership();
  const first = await attemptResume(host, run, checkedResumeCursor(run), detachedProcessOwner);
  answer?.(await continuationOf(host, run, first.admission));
  let pending = await first.finish();
  while (pending !== undefined) {
    const { run: waiting, wait } = pending;
    if ((await awaitDurableWaitDeadline(host, waiting.id, wait)) === 'stop') {
      reportTakenOver(
        waiting,
        `Run ${waiting.id} went on from its wait without this process, which stops here.`
      );
      return;
    }
    const made: { attempt?: ResumeAttempt } = {};
    // As a wake pass does it, so a refusal is recorded where attention reads it.
    const outcome = await wakeContinuation(
      host.deps.store,
      waiting,
      wait.cursor,
      new Date(),
      async (_run, cursor) => {
        made.attempt = await attemptResume(host, waiting, cursor, detachedProcessOwner);
        return made.attempt.admission;
      }
    );
    // The attempt threw: a fault, which the wake step reports as `failed`.
    if (made.attempt === undefined)
      throw 'error' in outcome ? outcome.error : new Error(`Run ${waiting.id} was not continued.`);
    const { admission, finish } = made.attempt;
    if (admission.kind === 'refused' && takenOver(admission.refusal, waiting.id)) {
      reportTakenOver(waiting, admission.refusal.message);
      return;
    }
    pending = await finish();
  }
}

interface ResumeAttempt {
  admission: ContinuationAdmission;
  /**
   * Wait for an accepted segment to settle and report it: the wait this process wakes next, if it
   * paused on one. Throws why an attempt was not accepted.
   */
  finish: () => Promise<PendingWaitContinuation | undefined>;
}

async function attemptResume(
  host: WorkflowHost,
  run: WorkflowRun,
  cursor: ResumeRequestCursor | undefined,
  detachedProcessOwner: boolean
): Promise<ResumeAttempt> {
  const runId = run.id;
  let adapter = new CLIAdapter();
  let conversationId = runId;
  // Before the resume, so the segment's first row is not missed.
  const endProgress = await showRunProgress(host, runId);
  let admission: ContinuationAdmission | undefined;
  try {
    admission = await resumeWorkflowContinuation(
      host,
      runId,
      async run => {
        const history = await runHistory(host, run);
        if (history.kind === 'unavailable') return history;
        if (history.kind === 'conversation') {
          const { record, conversation } = history;
          adapter = new CLIAdapter({ recordMessage: (_id, ...message) => record(...message) });
          conversationId = conversation.platform_conversation_id;
        }
        return { kind: 'ready', platform: adapter, conversationId };
      },
      cursor,
      undefined,
      {
        guardOwnedRun: owned =>
          registerOwnedRunTermination({
            store: host.deps.store,
            ...owned,
            logModule: 'cli.workflow',
            detachedProcessOwner,
          }),
        ...(detachedProcessOwner ? { detachedProcessPid: process.pid } : {}),
      }
    );
  } finally {
    if (admission?.kind !== 'accepted') await endProgress();
  }
  const admitted = admission;
  return {
    admission: admitted,
    finish: async () => {
      if (admitted.kind === 'refused')
        throw new Error(admitted.refusal.message, { cause: admitted.error });
      if (admitted.kind === 'unavailable') {
        const parent = await readParentRecord(host.deps.store, run);
        throw new Error(notContinuableOnCli(run, parent, admitted).message, {
          cause: admitted.sourceError,
        });
      }
      const result = await admitted.settled.finally(endProgress);
      const { workflow } = admitted;
      return presentRunResult({
        host,
        workflow,
        result,
        adapter,
        conversationId,
        detachedProcessOwner,
      });
    },
  };
}

async function continuationOf(
  host: WorkflowHost,
  run: WorkflowRun,
  admission: ContinuationAdmission
): Promise<RunContinuation> {
  switch (admission.kind) {
    case 'accepted':
      return { ok: true };
    case 'refused':
      return { ok: false, refusal: resumeStateRefusal(admission.refusal) };
    case 'unavailable':
      return {
        ok: false,
        refusal: notContinuableOnCli(run, await readParentRecord(host.deps.store, run), admission),
      };
  }
}
