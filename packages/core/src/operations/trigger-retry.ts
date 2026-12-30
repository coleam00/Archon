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
import type { BundledSourcePlugins } from '../workflows/load-source-plugin';
import {
  keptMessageRetry,
  retrySameFault,
  type RetrySameFaultResult,
} from '../workflows/kept-message-retry';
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
    /** `retrySameFault`, followed by the surface's start of everything it wrote. */
    retrySameFault(receiptId: string, bindingId: string | undefined): Promise<RetrySameFaultResult>;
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
 * wait, pending, for their host's next drain, as a server's do. `bundled` holds the plugins
 * that map a kept message again.
 */
export function triggerRetryDeps(
  host: Pick<WorkflowHost, 'deps' | 'records'>,
  bundled: BundledSourcePlugins,
  started?: (written: readonly SourceReceiptAcceptance[]) => Promise<void>
): Pick<TriggerRetryDeps, 'triggerRetry'> {
  return {
    triggerRetry: {
      retry: async (receiptId, bindingId, grant) => {
        const retryKept = keptMessageRetry(host, bundled);
        const result = await retryRefusedStart(host, retryKept, receiptId, bindingId, grant);
        if (result.kind === 'retried' && !result.replay) await started?.([result.acceptance]);
        return result;
      },
      retrySameFault: async (receiptId, bindingId) => {
        const retryKept = keptMessageRetry(host, bundled);
        const result = await retrySameFault(host.deps.store, retryKept, receiptId, bindingId);
        const written = ('messages' in result ? result.messages : []).flatMap(message =>
          'retried' in message && !message.retried.replay ? [message.retried.acceptance] : []
        );
        if (written.length > 0) await started?.(written);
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

/** What no retry of a recorded start takes up. */
const RULE_AS_RECORDED = 'so a later change to its rule is not in it';

/**
 * How the start of a message runs when no retry can make it right: its event file cannot be
 * fired, and the same message sent again is a replay. Every text that names this route takes it
 * from here. Without `receiptId` it covers several starts, each listed with its own receipt.
 */
export function messageStartRoute(receiptId = '<its-new-receipt>'): string {
  return `start the right workflow by hand with the inputs \`archon trigger inspect ${receiptId}\` shows, or have the sender send it as a new message, with a new id`;
}

/** What a retry does with the refused start of a message, for the starts one command lists. */
export function messageRetryNote(): string {
  return `A retry runs the start as recorded, ${RULE_AS_RECORDED}. If the rule was wrong, ${messageStartRoute()}.`;
}

/**
 * What a retry run as recorded says about its definition: it ran what was recorded at the
 * refusal, so a change since then needs a new start. An operator's own start names the command
 * that made it. For any other, a retry's result does not say whether a message or a trigger file
 * made it, so the text gives the route of each.
 */
export function snapshotNote(start: {
  receiptId: string;
  bindingId: string;
  bindingRevision: string | null;
}): string {
  const { receiptId, bindingId, bindingRevision } = start;
  const recorded = `It runs the start as recorded${bindingRevision === null ? '' : ` at binding revision ${bindingRevision}`}`;
  const command = operatorStartCommand(bindingId);
  return command === undefined
    ? `${recorded}, ${RULE_AS_RECORDED}. If the rule was wrong and a message made the start, ${messageStartRoute(receiptId)}. If a trigger file made it, fire that file again.`
    : `${recorded}; to run the current definition, start it anew (on the CLI: ${command}).`;
}
