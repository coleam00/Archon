/**
 * Claiming and releasing an attention item: an operator takes a question before working it,
 * so another operator sees the holder and is refused an answer (`claim_held`) until the lease
 * ends or the holder lets go. Each is the implementation of its declaration in
 * `./operator-declarations`, on the operator table, and wraps the one implementation in
 * `./attention-items`.
 */
import {
  attentionClaimSchema,
  CLAIM_LEASE_DEFAULT_MINUTES,
  CLAIM_LEASE_MAX_MINUTES,
} from '@archon/workflows/schemas/attention-claim';
import { z } from 'zod';
import {
  claimAttentionItem,
  releaseAttentionItem,
  type AttentionItemClaimResult,
  type AttentionItemDeps,
} from './attention-items';
import {
  attentionRefusals,
  claimHeld,
  itemClosed,
  itemMoved,
  notPermitted,
  runDeleted,
  takesNoAnswerRefusal,
  unknownRef,
} from './attention-operations';
import { operationOver } from './operation';
import { operatorDeclarations } from './operator-declarations';

const operation = operationOver<AttentionItemDeps>();
const refSchema = z.string().min(1);

const CLAIM_REFUSALS = [
  'unknown_ref',
  'item_closed',
  'item_moved',
  'takes_no_answer',
  'not_permitted',
  'run_deleted',
  'claim_held',
] as const;

/** The refusal of a claim or release that did not reach the store, or that met another holder. */
function refused(ref: string, result: Exclude<AttentionItemClaimResult, { kind: 'claimed' }>) {
  switch (result.kind) {
    case 'unknown':
      return unknownRef(ref);
    case 'none':
      return itemClosed(ref, undefined);
    case 'moved':
      return itemMoved(ref, result.item.ref);
    case 'takes_no_answer':
      return takesNoAnswerRefusal(ref, result.item);
    case 'not_permitted':
      return notPermitted(ref, result.reason);
    case 'run_deleted':
      return runDeleted(ref);
    case 'claim_held':
      return claimHeld(ref, result.claim);
  }
}

export const claimAttentionItemInputSchema = z.strictObject({
  ref: refSchema.describe(
    'The attention item to claim, by the ref the attention queue lists; claiming again as the holder renews the lease from now'
  ),
  minutes: z
    .number()
    .int()
    .min(1)
    .max(CLAIM_LEASE_MAX_MINUTES)
    .optional()
    .describe(
      `How many minutes the claim holds, 1 to ${String(CLAIM_LEASE_MAX_MINUTES)} (default ${String(CLAIM_LEASE_DEFAULT_MINUTES)})`
    ),
});

/** A claim's result: the claim as it holds now, and `renewed` when the caller already held it. */
export const claimAttentionItemResultSchema = z.object({
  ref: refSchema,
  action: z.literal('claim'),
  claim: attentionClaimSchema,
  renewed: z.boolean(),
});

/**
 * Claim the question a ref names. The holder claiming again renews the lease from now; the
 * claim lapses by itself when the lease ends.
 */
const attentionClaim = operation(operatorDeclarations.attentionClaim, {
  input: claimAttentionItemInputSchema,
  result: claimAttentionItemResultSchema,
  refusals: { set: attentionRefusals, codes: CLAIM_REFUSALS },
  run: async (deps, { ref, minutes = CLAIM_LEASE_DEFAULT_MINUTES }, actor) => {
    const result = await claimAttentionItem(deps, ref, actor, minutes * 60_000);
    if (result.kind !== 'claimed') return refused(ref, result);
    return {
      ok: true,
      result: { ref, action: 'claim' as const, claim: result.claim, renewed: result.renewed },
    };
  },
});

export const releaseAttentionItemInputSchema = z.strictObject({
  ref: refSchema.describe(
    'The attention item whose claim to let go, by the ref the attention queue lists'
  ),
});

/** A release's result: `unchanged` when nobody held the item. */
export const releaseAttentionItemResultSchema = z.object({
  ref: refSchema,
  action: z.literal('release'),
  unchanged: z.boolean(),
});

/** Let go of the caller's claim on the question a ref names, so another operator can take it. */
const attentionRelease = operation(operatorDeclarations.attentionRelease, {
  input: releaseAttentionItemInputSchema,
  result: releaseAttentionItemResultSchema,
  refusals: { set: attentionRefusals, codes: CLAIM_REFUSALS },
  run: async (deps, { ref }, actor) => {
    const result = await releaseAttentionItem(deps, ref, actor);
    if (result.kind === 'released' || result.kind === 'not_held')
      return {
        ok: true,
        result: { ref, action: 'release' as const, unchanged: result.kind === 'not_held' },
      };
    return refused(ref, result);
  },
});

/** The claim operations; each is an entry on the operator table. */
export const attentionClaimOperationEntries = { attentionClaim, attentionRelease } as const;
