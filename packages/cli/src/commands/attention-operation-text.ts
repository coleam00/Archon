/**
 * How the attention operations (`workflow attention --ref`, `workflow attention --wait`,
 * `workflow answer --ref`, `workflow withdraw --ref`, `workflow label --ref`, `workflow claim
 * --ref`, `workflow release --ref`) read as CLI text: each result, a refusal
 * with the item it carries, and what a settling close started. The command itself is
 * the operator table's (`./operator-operations`).
 */
import type {
  AttentionRefusal,
  AttentionStart,
  attentionOperationEntries,
} from '@archon/core/operations/attention-operations';
import type { attentionClaimOperationEntries } from '@archon/core/operations/attention-claim-operations';
import { NOTHING_STARTED } from '@archon/core/operations/attention-items';
import { preparationRetryText } from '@archon/workflows/schemas/preparation-retry';
import type { AttentionQueueItem } from '@archon/workflows/attention-queue';
import { existsSync } from 'node:fs';
import {
  CLAIMABLE_START_BINDING_STATUSES,
  OWED_START_BINDING_STATUSES,
  readAsksCheckout,
} from '@archon/workflows/schemas/resource-start';
import { getItemCommand } from '@archon/workflows/item-get-command';
import { drainedHosts } from '@archon/core/workflows/trigger-host';
import {
  inspectStartCommand,
  replacedStartText,
  retryLine,
  type StartName,
} from '@archon/workflows/start-commands';
import { attentionItemLines } from './workflow-attention-text';
import { admittedByText } from './workflow-item-text';
import { runContinuationText } from './continuation-text';
import { OPERATION_EXITS } from '../utils/exit-codes';
import type { OperationText, OperationTextStore } from './operator-operations';

/** `settled` and `nothingStarted` in words, then what the settlement started. */
export function settlementText(
  result: { settled?: boolean; nothingStarted?: true },
  starts: string
): string {
  if (result.settled !== true) return starts;
  return ` That was the last open ask of its set; the set is settled.${result.nothingStarted === true ? ` ${NOTHING_STARTED}` : ''}${starts}`;
}

/** A refusal that carries its item shows it: what moves one that takes no answer, or how to answer a hidden question. */
function refusalText(refusal: AttentionRefusal): string {
  return refusal.code === 'takes_no_answer' || refusal.code === 'hidden_by_item_end'
    ? [`Error: ${refusal.message}`, ...attentionItemLines(refusal.item, 'full')].join('\n')
    : `Error: ${refusal.message}`;
}

type AttentionEntries = typeof attentionOperationEntries;

/** What each attention operation prints. */
export const ATTENTION_OPERATION_TEXT: {
  [Name in keyof AttentionEntries]: OperationText<AttentionEntries[Name], Name>;
} = {
  attentionGet: {
    text: async result =>
      [
        ...attentionItemLines(result.item, 'full'),
        ...(result.degraded === undefined
          ? []
          : [
              '    An end is recorded on this item but could not be read, so Archon cannot say whether it holds.',
            ]),
      ].join('\n'),
    refusal: refusalText,
  },
  attentionAnswer: {
    text: async (result, store) => {
      if (result.answered === 'ask')
        return result.unchanged
          ? `${result.ref} already has this answer; nothing changed.`
          : `Answered ${result.ref}.${settlementText(result, await startsText(result, store, () => drainedHosts(store)))}`;
      return `Answered ${result.ref} (run ${result.runId}). ${runContinuationText(result.continuation)}`;
    },
    refusal: refusalText,
  },
  attentionWithdraw: {
    text: async (result, store) =>
      result.unchanged
        ? `${result.ref} was already withdrawn; nothing changed.`
        : `Withdrew ${result.ref}.${settlementText(result, await startsText(result, store, () => drainedHosts(store)))}`,
    refusal: refusalText,
  },
  attentionFeed: {
    text: async result => {
      const next = `Next cursor: ${result.cursor}`;
      if (result.outcome === 'timeout') return `Nothing changed before the timeout.\n${next}`;
      const unread = result.degraded?.length ?? 0;
      return [
        ...result.items.flatMap(item => attentionItemLines(item, 'brief')),
        `${String(result.items.length)} new or changed, ${String(result.open.length)} open.${unread === 0 ? '' : ` ${String(unread)} paused run(s) could not be read; their items stay open.`}`,
        next,
      ].join('\n');
    },
    exitCode: result =>
      result.outcome === 'timeout' ? OPERATION_EXITS.attentionFeed.deadline.code : 0,
  },
  attentionLabel: {
    text: async result => {
      const labels = Object.entries(result.labels).map(([key, value]) => `${key}=${value}`);
      return `Labeled ${result.ref} (run ${result.runId}) at revision ${String(result.revision)}: ${labels.length === 0 ? 'no labels' : labels.join(', ')}.`;
    },
    refusal: refusalText,
  },
};

type AttentionClaimEntries = typeof attentionClaimOperationEntries;

/** What each claim operation prints. */
export const ATTENTION_CLAIM_OPERATION_TEXT: {
  [Name in keyof AttentionClaimEntries]: OperationText<AttentionClaimEntries[Name]>;
} = {
  attentionClaim: {
    text: async result =>
      `${result.renewed ? 'Renewed' : 'Claimed'} ${result.ref} until ${result.claim.leaseEnds}.`,
    refusal: refusalText,
  },
  attentionRelease: {
    text: async result =>
      result.unchanged
        ? `Nobody held ${result.ref}; nothing changed.`
        : `Released ${result.ref}; another operator can claim it now.`,
    refusal: refusalText,
  },
};

/** A close's result as the start text reads it: the item it acted on and its starts. */
interface ClosedResult {
  item: AttentionQueueItem;
  starts: readonly AttentionStart[];
}

/**
 * What a settling close says about the starts it wrote, from where each stood when the
 * operation returned: prepared, waiting for its host's drain (and whether this install
 * drains that host), or not started, with its receipt, the retry that starts it once its cause
 * is fixed, and how to start the stage by hand when the fix is to the trigger file.
 */
export async function startsText(
  result: ClosedResult,
  store: OperationTextStore,
  readServed: () => Promise<ReadonlySet<string>>
): Promise<string> {
  if (result.starts.length === 0) return '';
  try {
    return await describeStarts(result, store, readServed);
  } catch (error) {
    // The close has committed: a failure to read what to say about its starts is reported
    // beside the recorded answer, naming the starts, and never fails the command.
    const starts = result.starts.flatMap<StartName>(({ receiptId, bindings }) =>
      bindings.length === 0
        ? [{ startId: null, receiptId }]
        : bindings.map(({ startId, bindingId }) => ({ startId, receiptId, bindingId }))
    );
    return `\n\u26a0\ufe0f The settlement recorded ${String(starts.length)} bound stage start(s), but what to do about them could not be read: ${(error as Error).message}. See each: ${starts.map(start => inspectStartCommand(start)).join('; ')}.`;
  }
}

async function describeStarts(
  result: ClosedResult,
  store: OperationTextStore,
  readServed: () => Promise<ReadonlySet<string>>
): Promise<string> {
  const { starts } = result;
  const itemKey = result.item.item?.key ?? '<key>';
  const bindings = starts.flatMap(start =>
    start.bindings.map(binding => ({ receiptId: start.receiptId, ...binding }))
  );
  const withdrawn = bindings.filter(binding => binding.withdrawn);
  const replaced = bindings.filter(binding => binding.replacedBy !== null);
  const prepared = bindings.filter(
    binding => binding.status === 'complete' && !binding.withdrawn && binding.replacedBy === null
  );
  // Claimable, with the fault that stopped its last preparation.
  const stopped = bindings.filter(
    ({ status, error }) => CLAIMABLE_START_BINDING_STATUSES.includes(status) && error !== null
  );
  const waiting = bindings.filter(
    binding => OWED_START_BINDING_STATUSES.includes(binding.status) && !stopped.includes(binding)
  );
  // Each refused binding, at the hand-off (an unmatched receipt) or in preparation, offered a
  // retry when it recorded its start (`retryable`). A start a fault stopped is prepared again by
  // a drain of its host, so it is not here.
  const notStarted = starts.flatMap(
    (
      start
    ): {
      startId: string | null;
      receiptId: string;
      bindingId?: string;
      reason: string;
      retryable: boolean;
      refusal?: AttentionStart['bindings'][number]['refusal'];
    }[] => {
      const refused = start.bindings.filter(binding => binding.status === 'rejected');
      if (refused.length === 0)
        return start.outcome === 'matched'
          ? []
          : [
              {
                startId: null,
                receiptId: start.receiptId,
                reason: start.reason ?? 'its binding was rejected',
                retryable: false,
              },
            ];
      return refused.map(binding => ({
        startId: binding.startId,
        receiptId: start.receiptId,
        bindingId: binding.bindingId,
        reason:
          (start.outcome === 'matched' ? binding.error : (start.reason ?? binding.error)) ??
          'its binding was refused',
        retryable: binding.retryable,
        refusal: binding.refusal,
      }));
    }
  );
  const unread = starts.filter(start => start.unread !== undefined);
  const served = waiting.length > 0 ? await readServed() : new Set<string>();
  const recovery = notStarted.length > 0 ? await checkoutRecovery(result.item, store, itemKey) : '';
  return [
    ...(prepared.length > 0
      ? [
          ` It prepared ${String(prepared.length)} bound stage start(s) on the item; ${getItemCommand(result.item)} shows them.`,
        ]
      : []),
    ...withdrawn.map(
      start => `\nA bound stage start was withdrawn before it ran (${inspectStartCommand(start)}).`
    ),
    ...replaced.map(
      ({ replacedBy, ...start }) =>
        `\nA bound stage start ${replacedStartText(String(replacedBy))} (${inspectStartCommand(start)}).`
    ),
    ...waiting.map(({ hostId, ...start }) =>
      hostId === null
        ? `\nA bound stage waits, but its binding names no host (${inspectStartCommand(start)}).`
        : `\nA bound stage waits on host '${hostId}': ${admittedByText(hostId, served)} (${inspectStartCommand(start)}).`
    ),
    ...notStarted.map(
      ({ reason, retryable, refusal, ...start }) =>
        `\n\u26a0\ufe0f The next stage was not started: ${reason}. ${inspectStartCommand(start)} shows it${retryable ? `; ${retryLine(start, refusal)}` : ''}. To start it by hand, as after a fix to the trigger file, pass the inputs the binding should have passed: the answers as ${getItemCommand(result.item)} --json lists them, and the asking run's inputs and result. For a binding without checkout, put them in a file and run archon trigger fire --binding <trigger file> --item ${itemKey} --inputs <file>. For one that takes the asking run's checkout (on.asksSettled.checkout), which a fire refuses: ${recovery}`
    ),
    ...stopped.map(
      ({ error, retry, ...start }) =>
        `\n\u26a0\ufe0f A bound stage did not begin: ${error ?? ''}. ${retry === null ? "Its host's next drain prepares it again" : `It is ${preparationRetryText(retry)}`} (${inspectStartCommand(start)}).`
    ),
    ...unread.map(
      ({ receiptId, unread: error }) =>
        `\n\u26a0\ufe0f The settlement recorded a bound stage start, but where it stands could not be read: ${error ?? ''}. ${inspectStartCommand({ startId: null, receiptId })} shows it.`
    ),
  ].join('');
}

/**
 * How to start a stage that takes the asking run's checkout by hand, from what that run
 * recorded: adopt the run whose worktree holds the checkout (the asking run, or for a
 * read-only asking stage the run whose checkout it was given, never its deleted copy), or
 * run the asking workflow again when no checkout is left to hand over.
 */
async function checkoutRecovery(
  item: AttentionQueueItem,
  store: OperationTextStore,
  itemKey: string
): Promise<string> {
  const askingId = item.kind === 'ask' ? item.askedIn?.runId : undefined;
  const asking = askingId === undefined ? null : await store.getWorkflowRun(askingId);
  const recorded = asking ? readAsksCheckout(asking) : undefined;
  if (recorded === undefined || !('handoff' in recorded) || !existsSync(recorded.worktree))
    return `the checkout it left is gone or was never recorded, so run ${asking ? `'${asking.workflow_name}'` : 'the asking workflow'} again on the item.`;
  const holder = recorded.handoff.runId;
  return `run archon workflow run --workflow <stage> --project <project> --adopt ${holder} --item ${itemKey} with an --input <name>=<value> for each input the binding maps, since --adopt carries the checkout and not the answers. Run ${holder} holds the checkout${holder === asking?.id ? '' : `, which the read-only asking run ${asking?.id ?? ''} was given`}; adoption continues its branch as it is now.`;
}
