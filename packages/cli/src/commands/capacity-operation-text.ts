/**
 * How the capacity operations (`capacity list`, `capacity set`, `capacity release`) read as CLI text. The
 * command itself is the operator table's (`./operator-operations`).
 */
import type { capacityOperationEntries } from '@archon/core/operations/capacity-operations';
import type { ResultOf } from '@archon/core/operations/operation';
import type { ResourceSlotInspection } from '@archon/workflows/schemas/resource-slot';
import { queuedStartDrainLines } from '../utils/install-hosts';
import type { OperationText } from './operator-operations';
import { namedId } from '@archon/core/workflows/waiting-start-text';

const SOURCE_TEXT: Record<ResourceSlotInspection['source'], string> = {
  install_config: 'install config',
  start: 'from its starts (what they declare, or the default)',
};

/** Why a queued start goes ahead of others; the last rank goes ahead of none. */
const RANK_TEXT: Record<ResourceSlotInspection['queued'][number]['rank'], string> = {
  priority: ', goes ahead: its item has priority',
  underway: ', goes ahead: its item has already run on this resource',
  new: '',
};

/**
 * One resource: how many runs hold it of its limit, how many paused runs wait for it and how many
 * starts are queued, then each waiting run and each queued start in the order they go. A waiting
 * run keeps new starts out while it holds nothing, so it is named. With an items limit, then the
 * items that count: finishing, holding or ending one makes room.
 */
function slotLines({ resource, limit, source, ...slot }: ResourceSlotInspection): string[] {
  const { holders, waiters, queued, items } = slot;
  const waiting =
    waiters.length === 0 ? '' : ` ${String(waiters.length)} paused waiting to continue,`;
  return [
    `${resource}: ${String(holders.length)} of ${String(limit)} held (${SOURCE_TEXT[source]}),${waiting} ${String(queued.length)} queued`,
    ...waiters.map(
      ({ runId, workflowName, since }) =>
        `  run ${namedId(runId, workflowName)} waits to continue, first refused ${since}`
    ),
    ...queued.map(
      ({ requestId, workflowName, hostId, rank }) =>
        `  start ${namedId(requestId, workflowName)} is queued on host ${hostId}${RANK_TEXT[rank]}`
    ),
    ...(items === null
      ? []
      : [
          `  items: ${String(items.inWork.length)} of ${String(items.limit)} in work`,
          ...items.inWork.map(
            ({ key, title, runId }) =>
              `    item ${key}${title == null ? '' : `: ${title}`}, last run here ${runId}`
          ),
        ]),
  ];
}

type CapacityEntries = typeof capacityOperationEntries;
type ProviderAttempt = ResultOf<CapacityEntries['capacityList']>['attempts'][number];

function attemptLine(attempt: ProviderAttempt): string {
  const { provider, attemptId, acquiredAt } = attempt;
  const owner = attempt.owner
    ? `${attempt.owner.host} pid ${String(attempt.owner.pid)} (${attempt.ownerOnThisHost ? 'this host' : 'another host'})`
    : attempt.invalidOwner;
  return `  ${provider.padEnd(10)} ${attemptId}  ${owner} since ${acquiredAt}`;
}

/** What each capacity operation prints. */
export const CAPACITY_OPERATION_TEXT: {
  [Name in keyof CapacityEntries]: OperationText<CapacityEntries[Name]>;
} = {
  capacityList: {
    text: async ({ resources, attempts }) => {
      const lines =
        resources.length === 0
          ? ['No resource has a slot or a number in the install config yet.']
          : resources.flatMap(slotLines);
      // No attempts prints nothing: a list of one resource leaves them out, which reads the same.
      if (attempts.length > 0)
        lines.push('Provider attempts holding capacity:', ...attempts.map(attemptLine));
      return lines.join('\n');
    },
  },
  capacitySet: {
    text: async result => {
      const { resource, limit, previous, items, drainedHosts, slot, undrainedHosts } = result;
      const was = (number: number | null): string =>
        number === null ? 'it had no number there' : `was ${String(number)}`;
      const lines: string[] = [];
      if (limit !== null)
        lines.push(
          `Set ${resource} to ${String(limit)} runs at once in the install config (${was(previous)}).`
        );
      if (items !== null)
        lines.push(
          items.limit === null
            ? `Removed the items limit of ${resource} from the install config (${was(items.previous)}).`
            : `Set ${resource} to ${String(items.limit)} items in work in the install config (${was(items.previous)}).`
        );
      // A failed host is in `failures`, not `drainedHosts`: its retry advice below covers it.
      if (drainedHosts.length > 0) lines.push(`Drained host(s) ${drainedHosts.join(', ')}.`);
      if (slot !== null) {
        lines.push(...slotLines(slot));
        if (undrainedHosts.length > 0)
          lines.push(
            `Starts queued for host(s) ${undrainedHosts.join(', ')} wait for that host's drain.`
          );
      }
      const done = `${resource} is set${limit === null ? '' : ` to ${String(limit)}`}`;
      lines.push(...queuedStartDrainLines(result, done));
      return lines.join('\n');
    },
  },
  capacityRelease: {
    text: async ({ attempt }) => `Released provider attempt ${attempt}.`,
  },
};
