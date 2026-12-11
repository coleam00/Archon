/**
 * The trigger operations: start a refused binding start again (`archon trigger retry`). Each
 * is the implementation of its declaration in `./operator-declarations`; the operator table
 * (`./operator-operations`) holds them, and every surface reaches them through it.
 *
 * Core records the retry (`retryRefusedStart`); starting what it wrote is the surface's, as
 * for the starts an answer's settlement writes: the CLI prepares it before the operation reads
 * it back, and a server's drain prepares it on its host.
 */
import {
  bindingRefusalText,
  refusalFixLines,
  retryCommand,
} from '@archon/workflows/attention-text';
import {
  bindingRefusalSchema,
  type BindingRefusal,
} from '@archon/workflows/schemas/binding-refusal';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import type { IWorkflowStore } from '@archon/workflows/store';
import { z } from 'zod';
import type { UserRole } from '../schemas/user';
import type { WorkflowHost } from '../workflows/host-store';
import { isPreparationStageFailure } from '../workflows/preparation-refusal';
import { retryRefusedStart, type RetryRefusedStartResult } from '../workflows/retry-start';
import { attentionStartSchema, startBindingsOf, type AttentionStart } from './attention-operations';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { authorizeRunAction, UserLookupFailedError } from './run-authorization';

/** What retrying a refused start reads and writes. */
export interface RefusedStartDeps {
  refusedStarts: {
    /** `retryRefusedStart`, followed by the surface's start of what it wrote. */
    retry(receiptId: string, bindingId: string | undefined): Promise<RetryRefusedStartResult>;
    getStartReceipt: IWorkflowStore['getStartReceipt'];
    getUserRole(userId: string): Promise<UserRole | undefined>;
  };
}

/**
 * The deps over `host`. `started` is how the surface starts a retry's new receipt once it is
 * written, before the operation reads it back; a replay wrote nothing, so it starts nothing.
 * Without it the start waits, pending, for its host's next drain, as a server's are.
 */
export function refusedStartDeps(
  host: Pick<WorkflowHost, 'deps' | 'records'>,
  started?: (written: SourceReceiptAcceptance) => Promise<void>
): RefusedStartDeps {
  return {
    refusedStarts: {
      retry: async (receiptId, bindingId) => {
        const result = await retryRefusedStart(host, receiptId, bindingId);
        if (result.kind === 'retried' && !result.replay) await started?.(result.acceptance);
        return result;
      },
      getStartReceipt: id => host.deps.store.getStartReceipt(id),
      getUserRole: async userId => (await host.records.users.getUserById(userId))?.role,
    },
  };
}

export const refusedStartRefusalSchema = z.discriminatedUnion('code', [
  /** No receipt has this id. */
  z.object({ code: z.literal('unknown_receipt'), message: z.string() }),
  /** The receipt has no refused start, or the binding named was not refused. */
  z.object({ code: z.literal('not_refused'), message: z.string() }),
  /** The receipt refused several starts; `refused` lists them, and the input must name one. */
  z.object({
    code: z.literal('binding_required'),
    message: z.string(),
    refused: z.array(z.string()),
  }),
  /**
   * The start cannot be started again: it recorded none (refused while its inputs were
   * mapped), or for a start a run caused, its trigger file was removed or changed since.
   */
  z.object({ code: z.literal('not_retryable'), message: z.string() }),
  /**
   * The retry was written and refused again, with the current reason. `receiptId` is the
   * retry's receipt, linked to the refused one; retry that one once the cause is fixed.
   * `snapshot` and `bindingRevision` as in the result.
   */
  z.object({
    code: z.literal('refused_again'),
    message: z.string(),
    receiptId: z.string(),
    replay: z.boolean(),
    /** The refusal in words, with its fix when the engine knows one. */
    reason: z.string(),
    /** The refusal as the binding recorded it, when it recorded one. */
    refusal: bindingRefusalSchema.optional(),
    bindingRevision: z.string().nullable(),
    snapshot: z.boolean(),
  }),
  /** Only the operator side or an admin may retry a start: a refused start has no starter. */
  z.object({ code: z.literal('not_permitted'), message: z.string() }),
  inputInvalidRefusalSchema,
]);
export type RefusedStartRefusal = z.infer<typeof refusedStartRefusalSchema>;

export const refusedStartRefusals = refusalSet({
  name: 'RefusedStartRefusal',
  schema: refusedStartRefusalSchema,
  kinds: {
    unknown_receipt: 'unknown',
    not_refused: 'conflict',
    binding_required: 'invalid',
    not_retryable: 'conflict',
    refused_again: 'conflict',
    not_permitted: 'forbidden',
    input_invalid: 'invalid',
  },
  described: {
    unknown: 'No receipt has this id',
    forbidden: 'Only the operator side or an admin may retry a refused start',
    conflict:
      'The binding was not refused, cannot be retried, or its retry was refused again with the current reason',
    invalid: 'The request does not name one refused start',
  },
});

const { refuse } = refusedStartRefusals;

export const retryRefusedStartInputSchema = z.strictObject({
  receipt: z.string().min(1),
  /** The refused binding to retry; needed only when the receipt refused several. */
  binding: z.string().min(1).optional(),
});

/**
 * A retry that was not refused again: its receipt, linked to the refused one (`retries`), and
 * where its start stands. `replay` when this start was retried before. `snapshot` when the
 * start ran as recorded at binding revision `bindingRevision` (a fire, a schedule, a webhook
 * or a label): a fix to the binding since then is not in it, so fire the binding to run its
 * current definition. A start a run caused is checked against its unchanged trigger file.
 */
export const retryRefusedStartResultSchema = z.object({
  receiptId: z.string(),
  retries: z.string(),
  bindingId: z.string(),
  replay: z.boolean(),
  bindingRevision: z.string().nullable(),
  snapshot: z.boolean(),
  start: attentionStartSchema,
});

/** Why a retry's start was refused again: its recorded refusal, in words and as data. */
interface RefusedAgain {
  reason: string;
  refusal?: BindingRefusal;
}

/**
 * The retry's start, as its receipt reads once the surface started it, and why it was refused
 * again when it was: at the hand-off (unmatched) or in preparation or admission (rejected).
 */
async function readBack(
  deps: RefusedStartDeps,
  receiptId: string,
  written: SourceReceiptAcceptance
): Promise<{ start: AttentionStart; refusedAgain?: RefusedAgain }> {
  const inspected = await deps.refusedStarts.getStartReceipt(receiptId);
  if (inspected === null)
    return {
      start: { receiptId, outcome: written.outcome, bindings: [], unread: 'the receipt is gone' },
    };
  const start = {
    receiptId,
    outcome: inspected.outcome,
    ...(inspected.reason === null ? {} : { reason: inspected.reason }),
    bindings: startBindingsOf(inspected),
  };
  const rejected = inspected.bindings.find(binding => binding.status === 'rejected');
  if (rejected === undefined && inspected.outcome === 'matched') return { start };
  const { refusal, error = null } = rejected ?? {};
  // The detail a refusal at the hand-off stored, such as the branch a checkout is on; a
  // refusal in preparation stores only the stage, which the typed refusal says better.
  const detail = error === null || isPreparationStageFailure(error) ? undefined : error;
  const reason =
    refusal === undefined
      ? (detail ?? inspected.reason ?? 'no reason was recorded')
      : [
          detail === undefined
            ? bindingRefusalText(refusal)
            : `${bindingRefusalText(refusal)} (${detail})`,
          ...refusalFixLines(refusal),
        ].join('; ');
  return { start, refusedAgain: { reason, ...(refusal === undefined ? {} : { refusal }) } };
}

/**
 * What a retry run as recorded says about its binding: it ran the revision recorded at the
 * refusal, so a fix to the binding since then needs a fire.
 */
export function snapshotNote(bindingRevision: string | null): string {
  return `It runs the start as recorded${bindingRevision === null ? '' : ` at binding revision ${bindingRevision}`}; to run the binding's current definition, fire the binding again or let its source deliver the event again.`;
}

const operation = operationOver<RefusedStartDeps>();

/** Start a refused binding start again, from the start it recorded. */
const retryRefusedStartOperation = operation(operatorDeclarations.retryRefusedStart, {
  input: retryRefusedStartInputSchema,
  result: retryRefusedStartResultSchema,
  refusals: {
    set: refusedStartRefusals,
    codes: [
      'unknown_receipt',
      'not_refused',
      'binding_required',
      'not_retryable',
      'refused_again',
      'not_permitted',
    ],
  },
  run: async (deps, input, actor) => {
    if (actor.kind === 'unresolved') throw new UserLookupFailedError(actor.error);
    const role =
      actor.kind === 'user' ? await deps.refusedStarts.getUserRole(actor.userId) : undefined;
    // A refused start has no starter, so the run rule leaves the operator side and an admin.
    if (!authorizeRunAction(actor, null, role))
      return refuse({
        code: 'not_permitted',
        message:
          'Only an admin can retry a refused start. An operator can grant admin with `archon user role <user-id> admin`.',
      });
    const result = await deps.refusedStarts.retry(input.receipt, input.binding);
    switch (result.kind) {
      case 'unknown_receipt':
      case 'not_refused':
      case 'not_retryable':
        return refuse({ code: result.kind, message: result.message });
      case 'binding_required':
        return refuse({ code: result.kind, message: result.message, refused: result.refused });
      case 'retried': {
        const { start, refusedAgain } = await readBack(deps, result.receiptId, result.acceptance);
        if (refusedAgain !== undefined)
          return refuse({
            code: 'refused_again',
            message: `The retry was refused again: ${refusedAgain.reason}. Fix it, then ${retryCommand(result.receiptId)}${result.snapshot ? `. ${snapshotNote(result.bindingRevision)}` : ''}`,
            receiptId: result.receiptId,
            replay: result.replay,
            ...refusedAgain,
            bindingRevision: result.bindingRevision,
            snapshot: result.snapshot,
          });
        return {
          ok: true,
          result: {
            receiptId: result.receiptId,
            retries: input.receipt,
            bindingId: result.bindingId,
            replay: result.replay,
            bindingRevision: result.bindingRevision,
            snapshot: result.snapshot,
            start,
          },
        };
      }
    }
  },
});

/** The trigger operations; each is an entry on the operator table. */
export const triggerOperationEntries = { retryRefusedStart: retryRefusedStartOperation } as const;
