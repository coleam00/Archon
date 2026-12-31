import { describeHolds } from '@archon/workflows/schemas/hold';
import { startText } from '@archon/workflows/start-commands';
import type { StatusHeldStart } from '@archon/core/workflows/live-runs';

export function heldStartLine(start: StatusHeldStart): string {
  const by = `; held by ${describeHolds(start.holds)}`;
  switch (start.kind) {
    case 'trigger':
      return `  ${start.workflow ?? '(binding unreadable)'}  ${startText(start)}${start.itemKey === null ? '' : ` on ${start.itemKey}`}, received ${start.receivedAt}${by}`;
    case 'queued':
      return `  ${start.workflow ?? '(launch unreadable)'}  queued start ${start.requestId} on ${start.resource}, queued ${start.queuedAt}${by}`;
    case 'run':
      return `  ${start.workflow}  run ${start.runId}, waiting in the process that started it${by}`;
  }
}
