/**
 * The trigger operations: `archon trigger retry`, which starts a refused binding start again
 * (by its receipt) or finishes a hand-off trigger files that did not read left incomplete (by
 * the stopped item's ref). Each is the implementation of its declaration in
 * `./operator-declarations`; the operator table (`./operator-operations`) holds them, and every
 * surface reaches them through it.
 *
 * Core records the retry (`retryRefusedStart`, `retryHandOff`); starting what it wrote is the
 * surface's, as for the starts an answer's settlement writes: the CLI prepares it before the
 * operation reads it back, and a server's drain prepares it on its host.
 */
import {
  bindingRefusalText,
  refusalFixLines,
  retryCommand,
} from '@archon/workflows/attention-text';
import { stoppedRunIdOfRef } from '@archon/workflows/attention-item-refs';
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
import {
  retryHandOff,
  type HandOffFile,
  type RetryHandOffResult,
} from '../workflows/retry-handoff';
import { attentionStartSchema, startBindingsOf, type AttentionStart } from './attention-operations';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { authorizeRunAction, UserLookupFailedError } from './run-authorization';

/** What `trigger retry` reads and writes. */
export interface TriggerRetryDeps {
  triggerRetry: {
    /** `retryRefusedStart`, followed by the surface's start of what it wrote. */
    retry(receiptId: string, bindingId: string | undefined): Promise<RetryRefusedStartResult>;
    /** `retryHandOff`, followed by the surface's start of what it wrote. */
    retryHandOff(runId: string): Promise<RetryHandOffResult>;
    getStartReceipt: IWorkflowStore['getStartReceipt'];
    getUserRole(userId: string): Promise<UserRole | undefined>;
  };
}

/**
 * The deps over `host`. `started` is how the surface starts what a retry wrote, before the
 * operation reads it back; a replay wrote nothing, so it starts nothing. Without it the starts
 * wait, pending, for their host's next drain, as a server's do.
 */
export function triggerRetryDeps(
  host: Pick<WorkflowHost, 'deps' | 'records'>,
  started?: (written: readonly SourceReceiptAcceptance[]) => Promise<void>
): TriggerRetryDeps {
  return {
    triggerRetry: {
      retry: async (receiptId, bindingId) => {
        const result = await retryRefusedStart(host, receiptId, bindingId);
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
      getUserRole: async userId => (await host.records.users.getUserById(userId))?.role,
    },
  };
}

/** A listed file a hand-off retry could not hand on: it still does not read, or its asks are open. */
const notHandedOnFileSchema = z.discriminatedUnion('status', [
  z.object({
    file: z.string(),
    status: z.literal('still_unread'),
    reason: z.string(),
    fix: z.string(),
  }),
  z.object({ file: z.string(), status: z.literal('waits_for_asks') }),
]);

export const triggerRetryRefusalSchema = z.discriminatedUnion('code', [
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
  /** The ref names no stopped item: it is not a `stopped:<run-id>` ref, or no run has the id. */
  z.object({ code: z.literal('unknown_ref'), message: z.string() }),
  /** The stopped run's stop lists no trigger file that did not read: its hand-off is complete. */
  z.object({ code: z.literal('not_incomplete'), message: z.string() }),
  /**
   * No listed file could be handed on, and nothing was written: each still does not read
   * (with why and its fix), or binds the run's asks, which are still open.
   */
  z.object({
    code: z.literal('not_handed_on'),
    message: z.string(),
    files: z.array(notHandedOnFileSchema),
  }),
  /** The run's recorded workflow cannot be read, so its end cannot be handed on again. */
  z.object({ code: z.literal('end_unreadable'), message: z.string() }),
  /** Only the operator side or an admin may retry a start: a refused start has no starter. */
  z.object({ code: z.literal('not_permitted'), message: z.string() }),
  inputInvalidRefusalSchema,
]);
export type TriggerRetryRefusal = z.infer<typeof triggerRetryRefusalSchema>;

export const triggerRetryRefusals = refusalSet({
  name: 'TriggerRetryRefusal',
  schema: triggerRetryRefusalSchema,
  kinds: {
    unknown_receipt: 'unknown',
    not_refused: 'conflict',
    binding_required: 'invalid',
    not_retryable: 'conflict',
    refused_again: 'conflict',
    unknown_ref: 'unknown',
    not_incomplete: 'conflict',
    not_handed_on: 'conflict',
    end_unreadable: 'conflict',
    not_permitted: 'forbidden',
    input_invalid: 'invalid',
  },
  described: {
    unknown: 'No receipt has this id, or the ref names no stopped item',
    forbidden: 'Only the operator side or an admin may retry a refused start',
    conflict:
      'The binding was not refused, cannot be retried, or its retry was refused again with the current reason; or the hand-off is complete or none of its files can be handed on yet',
    invalid: 'The request does not name one refused start or one stopped item',
  },
});

const { refuse } = triggerRetryRefusals;

export const triggerRetryInputSchema = z.union(
  [
    z.strictObject({
      receipt: z.string().min(1),
      /** The refused binding to retry; needed only when the receipt refused several. */
      binding: z.string().min(1).optional(),
    }),
    /** A stopped item whose hand-off is incomplete, by the ref attention lists it under. */
    z.strictObject({ ref: z.string().min(1) }),
  ],
  {
    error:
      'Name one refused start with receipt (and binding when it refused several), or one stopped item whose hand-off is incomplete with ref.',
  }
);

/**
 * A retry that was not refused again: its receipt, linked to the refused one (`retries`), and
 * where its start stands. `replay` when this start was retried before. `snapshot` when the
 * start ran as recorded at binding revision `bindingRevision` (a fire, a schedule, a webhook
 * or a label): a fix to the binding since then is not in it, so fire the binding to run its
 * current definition. A start a run caused is checked against its unchanged trigger file.
 */
const receiptRetryResultSchema = z.object({
  receiptId: z.string(),
  retries: z.string(),
  bindingId: z.string(),
  replay: z.boolean(),
  bindingRevision: z.string().nullable(),
  snapshot: z.boolean(),
  start: attentionStartSchema,
});

/**
 * What a hand-off retry did with each file the stop listed: `handed_on` with the starts it
 * made, each as its receipt reads once the surface started it, a refused binding with its
 * reason; `replay` when it was already handed on (by another retry, or by the settlement of
 * the run's asks); or why it was not handed on.
 */
const handOffRetryResultSchema = z.object({
  ref: z.string(),
  runId: z.string(),
  files: z.array(
    z.discriminatedUnion('status', [
      z.object({
        file: z.string(),
        status: z.literal('handed_on'),
        starts: z.array(attentionStartSchema),
      }),
      z.object({ file: z.string(), status: z.literal('replay') }),
      ...notHandedOnFileSchema.options,
    ])
  ),
});

export const triggerRetryResultSchema = z.union([
  receiptRetryResultSchema,
  handOffRetryResultSchema,
]);
export type TriggerRetryResult = z.infer<typeof triggerRetryResultSchema>;
type HandOffRetryResult = z.infer<typeof handOffRetryResultSchema>;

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
  deps: TriggerRetryDeps,
  receiptId: string,
  written: SourceReceiptAcceptance
): Promise<{ start: AttentionStart; refusedAgain?: RefusedAgain }> {
  const inspected = await deps.triggerRetry.getStartReceipt(receiptId);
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

const operation = operationOver<TriggerRetryDeps>();

/**
 * Start a refused binding start again, from the start it recorded; or hand a stopped run's end
 * on to the trigger files that did not read when it completed.
 */
const triggerRetryOperation = operation(operatorDeclarations.triggerRetry, {
  input: triggerRetryInputSchema,
  result: triggerRetryResultSchema,
  refusals: {
    set: triggerRetryRefusals,
    codes: [
      'unknown_receipt',
      'not_refused',
      'binding_required',
      'not_retryable',
      'refused_again',
      'unknown_ref',
      'not_incomplete',
      'not_handed_on',
      'end_unreadable',
      'not_permitted',
    ],
  },
  run: async (deps, input, actor) => {
    if (actor.kind === 'unresolved') throw new UserLookupFailedError(actor.error);
    const role =
      actor.kind === 'user' ? await deps.triggerRetry.getUserRole(actor.userId) : undefined;
    // A refused start has no starter, so the run rule leaves the operator side and an admin.
    if (!authorizeRunAction(actor, null, role))
      return refuse({
        code: 'not_permitted',
        message:
          'Only an admin can retry a refused start. An operator can grant admin with `archon user role <user-id> admin`.',
      });
    if ('ref' in input) return retryHandOffOf(deps, input.ref);
    const result = await deps.triggerRetry.retry(input.receipt, input.binding);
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
            message: `The retry was refused again: ${refusedAgain.reason}. Fix it, then ${retryCommand({ receipt: result.receiptId })}${result.snapshot ? `. ${snapshotNote(result.bindingRevision)}` : ''}`,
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

/** The hand-off retry of the stopped item `ref` names, each start read back once started. */
async function retryHandOffOf(deps: TriggerRetryDeps, ref: string) {
  const runId = stoppedRunIdOfRef(ref);
  const result =
    runId === undefined
      ? ({
          kind: 'unknown_ref',
          message: `'${ref}' is not the ref of a stopped item: a hand-off is retried by the stopped:<run-id> ref attention lists the item under.`,
        } as const)
      : await deps.triggerRetry.retryHandOff(runId);
  switch (result.kind) {
    case 'unknown_ref':
    case 'not_incomplete':
    case 'end_unreadable':
      return refuse({ code: result.kind, message: result.message });
    case 'not_handed_on':
      return refuse({
        code: result.kind,
        message: result.message,
        files: result.files.flatMap(file =>
          file.status === 'still_unread' || file.status === 'waits_for_asks' ? [file] : []
        ),
      });
    case 'retried': {
      const files: HandOffRetryResult['files'] = [];
      for (const file of result.files) files.push(await handOffFileOf(deps, file));
      return { ok: true as const, result: { ref, runId: result.runId, files } };
    }
  }
}

async function handOffFileOf(
  deps: TriggerRetryDeps,
  file: HandOffFile
): Promise<HandOffRetryResult['files'][number]> {
  if (file.status !== 'handed_on') return file;
  const starts = [];
  for (const written of file.written)
    starts.push((await readBack(deps, written.receipt.id, written)).start);
  return { file: file.file, status: 'handed_on', starts };
}

/** The trigger operations; each is an entry on the operator table. */
export const triggerOperationEntries = { triggerRetry: triggerRetryOperation } as const;
