/**
 * How the CLI words and prints what a paused run that is ready to continue waits for
 * (`readCapacityWaitNow`): `workflow get`, the follow of `workflow run` and `workflow runs --item`
 * all take it from here, so they say the same.
 */
import { fullSlotLines, namedId, runHoldLines } from '@archon/core/workflows/waiting-start-text';
import type { CapacityWait } from '@archon/workflows/capacity-wait';
import type { ResourceSlotInspection } from '@archon/workflows/schemas/resource-slot';

/** The earlier waiting run that keeps a run out of a slot its holders do not fill. */
const aheadLines = (
  slot: ResourceSlotInspection,
  { runId, workflowName }: NonNullable<CapacityWait['ahead']>
): string[] => [
  `Waiting for resource '${slot.resource}': ${String(slot.holders.length)} of ${String(slot.limit)} held, but an earlier paused run goes first:`,
  `  run ${namedId(runId, workflowName)}`,
];

export function capacityWaitLines({ slot, ahead, runHolds }: CapacityWait): string[] {
  return [
    ...(ahead === null ? fullSlotLines(slot) : aheadLines(slot, ahead)),
    ...runHoldLines(runHolds),
    'The run is ready to continue and needs no answer. A wake pass continues it once the resource has room for it.',
  ];
}
