import { describeHolds } from '@archon/workflows/schemas/hold';
import type { StatusHeldStart } from '@archon/core/workflows/live-runs';

export function heldStartLine(start: StatusHeldStart): string {
  const by = `; held by ${describeHolds(start.holds)}`;
  switch (start.kind) {
    case 'trigger':
      return `  ${start.workflow ?? '(binding unreadable)'}  receipt ${start.receiptId} binding ${start.bindingId}${start.itemKey === null ? '' : ` on ${start.itemKey}`}, received ${start.receivedAt}${by}`;
    case 'queued':
      return `  ${start.workflow ?? '(launch unreadable)'}  queued request ${start.requestId} on ${start.resource}, queued ${start.queuedAt}${by}`;
    case 'run':
      return `  ${start.workflow}  run ${start.runId}, waiting in the process that started it${by}`;
  }
}
