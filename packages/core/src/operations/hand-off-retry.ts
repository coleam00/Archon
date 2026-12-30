/**
 * What `triggerRetryHandOff` (`./trigger-operations`) reads and writes, and how a surface builds
 * that from its workflow host. Apart from the operation, as `./start-retry` is.
 */
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { WorkflowHost } from '../workflows/host-store';
import { retryHandOff, type RetryHandOffResult } from '../workflows/retry-handoff';

export interface HandOffRetryDeps {
  handOffRetry: {
    /** `retryHandOff`, followed by the surface's start of what it wrote. */
    retryHandOff(runId: string): Promise<RetryHandOffResult>;
    getStartReceipt: IWorkflowStore['getStartReceipt'];
  };
}

/** The deps over `host`; `started` as `startRetryDeps` takes it. */
export function handOffRetryDeps(
  host: Pick<WorkflowHost, 'deps' | 'records'>,
  started?: (written: readonly SourceReceiptAcceptance[]) => Promise<void>
): HandOffRetryDeps {
  return {
    handOffRetry: {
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
    },
  };
}
