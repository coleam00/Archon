/**
 * A claim on an attention item: an operator's lease on the question a ref names, so two
 * operators never work or answer the same one. A claim is held while its lease runs; it
 * lapses at `leaseEnds` with nothing acting, because every reader compares the lease with
 * now as it reads. Claiming is optional: an item nobody holds takes anyone's answer.
 */
import { z } from 'zod';
import type { ItemAct } from './item-act';
import {
  attentionAnswererProofSchema,
  storedAttentionAnswererSchema,
  type AttentionAnswerer,
  type AttentionAnswererProof,
} from './run-wait';

/**
 * Who holds a claim, as an answer records who gave it (`answererOf`): a declared name (the
 * operator unnamed is the install operator by name), a signed-in user, or null for nobody named.
 */
export type ClaimHolder = AttentionAnswerer | null;

export const attentionClaimSchema = z
  .object({
    /** The holder; null names nobody. */
    by: storedAttentionAnswererSchema.nullable(),
    /** How the holder's name was established; null when the record does not say. */
    byProof: attentionAnswererProofSchema.nullable(),
    /** When the lease ends and the item is free again, unless the holder claims it again. */
    leaseEnds: z.string().datetime(),
  })
  .meta({ id: 'AttentionClaim' });
export type AttentionClaim = z.infer<typeof attentionClaimSchema>;

export const CLAIM_LEASE_DEFAULT_MINUTES = 15;
export const CLAIM_LEASE_MAX_MINUTES = 120;

/**
 * Whether two holders are the same operator: the one equality every claim reader uses. It
 * compares names only, never how a name was established, so an operator token and `--as`
 * with the same name hold as one operator: the proof is attribution, not authorization.
 */
export function sameClaimHolder(a: ClaimHolder, b: ClaimHolder): boolean {
  if (a === null || b === null) return a === b;
  if ('declared' in a) return 'declared' in b && a.declared === b.declared;
  return 'userId' in b && a.userId === b.userId;
}

/**
 * Whether `claim` keeps `by` from answering: it exists and someone else holds it. The caller
 * passes only a claim whose lease still runs.
 */
export function claimBlocks(
  claim: AttentionClaim | undefined,
  by: ClaimHolder
): claim is AttentionClaim {
  return claim !== undefined && !sameClaimHolder(claim.by, by);
}

/**
 * A claim holder or answerer in words: an operator's name with how it was established
 * (`operator alice (token)`, `operator alice (declared)`, or bare when the record does not
 * say), a user, or nobody named. Every surface that prints one uses it.
 */
export function claimHolderText(by: ClaimHolder, byProof: AttentionAnswererProof | null): string {
  if (by === null) return 'nobody named';
  if ('userId' in by) return `user ${by.userId}`;
  return byProof === null ? `operator ${by.declared}` : `operator ${by.declared} (${byProof})`;
}

/**
 * Who did an act and through what, in words; only the surface when nobody said who they were.
 * The run API serves it, because the web console cannot import the engine.
 */
export function actorText({ by, byProof, via }: Pick<ItemAct, 'by' | 'byProof' | 'via'>): string {
  return by === null ? via : `${claimHolderText(by, byProof)} via ${via}`;
}

/** A claim in words, as every surface prints it. */
export function claimText(claim: AttentionClaim): string {
  return `claimed by ${claimHolderText(claim.by, claim.byProof)} until ${claim.leaseEnds}`;
}

/** What a claim write did: took or renewed the claim, or found someone else holding it. */
export type AttentionClaimWrite =
  | { kind: 'claimed'; claim: AttentionClaim; renewed: boolean }
  | { kind: 'held'; claim: AttentionClaim };

/** What a release did: nobody held the item, someone else does, or the holder let it go. */
export type AttentionClaimRelease =
  { kind: 'released' } | { kind: 'not_held' } | { kind: 'held'; claim: AttentionClaim };

/**
 * The claims on attention items, keyed by the item's ref. The answer writes read the claim
 * of the item they answer in their own transaction, so an answer and a claim never both pass.
 */
export interface IAttentionClaimStore {
  /** The claims whose lease runs now, by ref; with `refs`, those on the items it names. */
  listAttentionClaims(refs?: readonly string[]): Promise<ReadonlyMap<string, AttentionClaim>>;
  /**
   * Claim `ref` for `by` until `leaseMs` from now. A claim nobody holds, or whose lease ended,
   * is taken; the holder claiming again renews it from now; anyone else gets `held`.
   */
  claimAttentionItem(input: {
    ref: string;
    by: ClaimHolder;
    byProof: AttentionAnswererProof | null;
    leaseMs: number;
  }): Promise<AttentionClaimWrite>;
  /** Let go of `by`'s claim on `ref`; someone else's claim is `held` and stays. */
  releaseAttentionClaim(input: { ref: string; by: ClaimHolder }): Promise<AttentionClaimRelease>;
}
