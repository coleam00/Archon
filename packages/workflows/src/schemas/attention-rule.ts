/**
 * What an attention rule remembers between two looks: which open entries it knows, which of them
 * still wait for a start, and its last start. It records what the rule was told and never decides
 * what is open: the attention list does.
 */
import { z } from 'zod';
import type { SourceReceiptAcceptance } from './resource-start';

/**
 * How an entry stands for the rule. `known`: it starts nothing. `waiting`: a start is owed for it.
 * `handed`: the latest start was told of it, so a start is owed for it when that one never ran:
 * refused, and not withdrawn.
 */
export const attentionStandingSchema = z.enum(['known', 'waiting', 'handed']);

/**
 * One open entry a rule remembers. A persisted document older and newer binaries both read: unknown
 * keys are dropped, and a standing this binary does not know starts nothing.
 */
export const attentionRuleEntrySchema = z.object({
  ref: z.string(),
  kind: z.string(),
  /** When this opening of the entry dates from; null when it records no time. */
  openedAt: z.string().nullable(),
  /** The execution claim of the run that holds it, for an entry that records no time. */
  claim: z.string().optional(),
  standing: attentionStandingSchema.catch('known'),
  /** The run it reads from: while that run does not read, the entry is not taken as closed. */
  runId: z.string().optional(),
  /** The machine that listed it, for a kind only that machine can see: no other one closes it. */
  host: z.string().optional(),
});
export type AttentionRuleEntry = z.infer<typeof attentionRuleEntrySchema>;

export interface AttentionRuleMemory {
  /** Counts the writes, so a write decided on an older read is refused. */
  revision: number;
  /** Since when the rule counted at its last look: its file's change time. */
  since: string;
  entries: AttentionRuleEntry[];
  /** The rule's latest start and when it was recorded; null before its first. */
  lastStart: { receiptId: string; at: string } | null;
}

/** Another look wrote the rule's memory first: nothing was recorded, and a new look decides. */
export class AttentionRuleMovedError extends Error {
  constructor(readonly sourceInstanceId: string) {
    super(`Attention rule '${sourceInstanceId}' was looked at by another process meanwhile.`);
    this.name = 'AttentionRuleMovedError';
  }
}

/** The memory a start was decided on, and what it holds once the start is recorded. */
export interface AttentionStartGuard {
  expectedRevision: number;
  entries: readonly AttentionRuleEntry[];
}

/** The memory of each attention rule, by its file's `sourceInstanceId`. A file store has none and refuses both writes. */
export interface IAttentionRuleStore {
  readAttentionRule(sourceInstanceId: string): Promise<AttentionRuleMemory | null>;
  /**
   * Write what the rule remembers, only while its revision is `expectedRevision` (null: while it
   * has none). False when it moved; otherwise its revision is one higher, and 1 for its first.
   */
  saveAttentionRule(
    sourceInstanceId: string,
    expectedRevision: number | null,
    memory: Pick<AttentionRuleMemory, 'since' | 'entries'>
  ): Promise<boolean>;
  /**
   * `acceptStartReceipt` for a start of the rule its source names, in one transaction with what the
   * rule then remembers, this start as its latest. It throws `AttentionRuleMovedError` and writes
   * nothing unless the revision is still the expected one, so of two looks that saw one change,
   * one records a start.
   */
  acceptAttentionStart(
    input: SourceReceiptAcceptance,
    guard: AttentionStartGuard
  ): Promise<{ receiptId: string; replay: boolean }>;
}
