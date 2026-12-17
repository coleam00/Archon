/**
 * How the capacity operations (`capacity list`, `capacity set`, `capacity release`) read as CLI text. The
 * command itself is the operator table's (`./operator-operations`).
 */
import type { capacityOperationEntries } from '@archon/core/operations/capacity-operations';
import type { ResourceSlotInspection } from '@archon/workflows/schemas/resource-slot';
import { drainFailureAdvice } from '../utils/install-hosts';
import type { OperationText } from './operator-operations';

const SOURCE_TEXT: Record<ResourceSlotInspection['source'], string> = {
  install_config: 'install config',
  start: 'from its starts (what they declare, or the default)',
};

/** One resource on one line: how many runs hold it of its limit, and how many wait. */
function slotLine(slot: ResourceSlotInspection): string {
  return `${slot.resource}: ${String(slot.holders.length)} of ${String(slot.limit)} held (${SOURCE_TEXT[slot.source]}), ${String(slot.queued.length)} queued`;
}

type CapacityEntries = typeof capacityOperationEntries;

/** What each capacity operation prints. */
export const CAPACITY_OPERATION_TEXT: {
  [Name in keyof CapacityEntries]: OperationText<CapacityEntries[Name]>;
} = {
  capacityList: {
    text: async ({ resources }) =>
      resources.length === 0
        ? 'No resource has a slot or a number in the install config yet.'
        : resources.map(slotLine).join('\n'),
  },
  capacitySet: {
    text: async ({ resource, limit, previous, drainedHosts, failures, slot, undrainedHosts }) => {
      const lines = [
        `Set ${resource} to ${String(limit)} runs at once in the install config (${previous === null ? 'it had no number there' : `was ${String(previous)}`}).`,
      ];
      // A failed host is in `failures`, not `drainedHosts`: its retry advice below covers it.
      if (drainedHosts.length > 0) lines.push(`Drained host(s) ${drainedHosts.join(', ')}.`);
      else if (failures.length === 0)
        lines.push('No trigger file on this install names a host to drain.');
      if (slot !== null) {
        lines.push(slotLine(slot));
        if (undrainedHosts.length > 0)
          lines.push(
            `Starts queued for host(s) ${undrainedHosts.join(', ')} wait for that host's drain.`
          );
      }
      for (const failure of failures)
        lines.push(drainFailureAdvice(failure, `${resource} is set to ${String(limit)}`));
      return lines.join('\n');
    },
  },
  capacityRelease: {
    text: async ({ attempt }) => `Released provider attempt ${attempt}.`,
  },
};
