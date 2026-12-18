import type { LinkedRunEndedStart, SourceReceiptAcceptance } from '../schemas/resource-start';

/**
 * A retry of a completed run's incomplete hand-off (`retry-handoff.ts` in core), for the
 * store to write in one transaction: each trigger file its stop lists that now reads, with
 * the receipts and linked starts its bindings make of the run's end or settled asks (none
 * when they bind nothing).
 */
export interface HandOffCompletion {
  runId: string;
  files: readonly {
    file: string;
    receipts: readonly SourceReceiptAcceptance[];
    linked: readonly LinkedRunEndedStart[];
  }[];
}

/**
 * What a hand-off completion wrote: each file it took off the stop with the receipts it
 * wrote for it, and the files already handed on (`replayed`), for which it wrote nothing.
 */
export interface HandOffCompleted {
  handedOn: { file: string; written: SourceReceiptAcceptance[] }[];
  replayed: string[];
}

/** Finishing the hand-off trigger files that did not read left incomplete. */
export interface IHandOffStore {
  /**
   * Finish a hand-off a completed run's end owes the files its stop lists in
   * `handOffIncomplete`, once per run and file: under the run's row lock, a file the stop no
   * longer lists is a replay and writes nothing, and so is one whose every delivery is
   * already recorded (a settlement handed it on). Each other file's receipts are written,
   * refusals are recorded on the stop as the completing write records them, and the files
   * leave `handOffIncomplete`; the key goes once it lists none. A store without items
   * refuses it.
   */
  completeHandOff(input: HandOffCompletion): Promise<HandOffCompleted>;
}
