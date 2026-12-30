/**
 * What `trigger retry` (`./trigger-operations`) reads and writes, how a surface builds that
 * from its workflow host, and how a retry run as recorded reads. It lives apart from the
 * operation so a surface builds its deps and text without importing an operation's module:
 * surfaces reach the operations only through the operator table.
 */
import type { ItemAct } from '@archon/workflows/schemas/item-act';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import type { IWorkflowStore } from '@archon/workflows/store';
import { operatorStartCommand } from '@archon/workflows/trigger-commands';
import type { WorkflowHost } from '../workflows/host-store';
import { retryRefusedStart, type RetryRefusedStartResult } from '../workflows/retry-start';
import { retryHandOff, type RetryHandOffResult } from '../workflows/retry-handoff';
import type { RecordedHostsStore } from '../workflows/trigger-host';
import type { StartRetrierDeps } from './start-retrier';

/** What `trigger retry` reads and writes. */
export interface TriggerRetryDeps extends StartRetrierDeps {
  triggerRetry: {
    /** `retryRefusedStart`, followed by the surface's start of what it wrote. */
    retry(
      receiptId: string,
      bindingId: string | undefined,
      grant?: ItemAct
    ): Promise<RetryRefusedStartResult>;
    /** `retryHandOff`, followed by the surface's start of what it wrote. */
    retryHandOff(runId: string): Promise<RetryHandOffResult>;
    getStartReceipt: IWorkflowStore['getStartReceipt'];
    recordAnswerOwed: IWorkflowStore['recordAnswerOwed'];
    /** Checks the run a grant says it comes from (`itemAct`). */
    getWorkflowRun: IWorkflowStore['getWorkflowRun'];
  } & RecordedHostsStore;
}

/**
 * The deps over `host`. `started` is how the surface starts what a retry wrote, before the
 * operation reads it back; a replay wrote nothing, so it starts nothing. Without it the starts
 * wait, pending, for their host's next drain, as a server's do.
 */
export function triggerRetryDeps(
  host: Pick<WorkflowHost, 'deps' | 'records'>,
  started?: (written: readonly SourceReceiptAcceptance[]) => Promise<void>
): Pick<TriggerRetryDeps, 'triggerRetry'> {
  return {
    triggerRetry: {
      retry: async (receiptId, bindingId, grant) => {
        const result = await retryRefusedStart(host, receiptId, bindingId, grant);
        if (result.kind === 'retried' && !result.replay) await started?.([result.acceptance]);
        return result;
      },
      retryHandOff: async runId => {
        const result = await retryHandOff(host, runId);
        const written =
          result.kind === 'retried'
            ? result.files.flatMap(file => (file.status === 'handed_on' ? file.written : []))
            : [];
        if (written.length > 0) await started?.(written);
        return result;
      },
      getStartReceipt: id => host.deps.store.getStartReceipt(id),
      recordAnswerOwed: (id, owed) => host.deps.store.recordAnswerOwed(id, owed),
      getWorkflowRun: id => host.deps.store.getWorkflowRun(id),
      listQueuedStartsOffHosts: hostIds => host.deps.store.listQueuedStartsOffHosts(hostIds),
    },
  };
}

/**
 * What a retry run as recorded says about its definition: it ran what was recorded at the
 * refusal, so a change since then needs a new start, by a fire of its binding or, for an
 * operator's own start, by the command that made it.
 */
export function snapshotNote(start: { bindingId: string; bindingRevision: string | null }): string {
  const { bindingId, bindingRevision } = start;
  const command = operatorStartCommand(bindingId);
  const current =
    command === undefined
      ? "to run the binding's current definition, fire the binding again or let its source deliver the event again"
      : `to run the current definition, start it anew (on the CLI: ${command})`;
  return `It runs the start as recorded${bindingRevision === null ? '' : ` at binding revision ${bindingRevision}`}; ${current}.`;
}
