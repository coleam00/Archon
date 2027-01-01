/** The lists of starts that have no run: every open one, and those a fault put back. */
import type { ResourceStartRunMetadata } from '../schemas/resource-start';

/**
 * A start with no run that is still open, as its row names it. Where it stands is not decided
 * here: `startStateOf` in `@archon/core` says that of the start's own record.
 */
export interface StartWithoutRun {
  /** Null for a start an older binary recorded without an id. */
  startId: string | null;
  /** The binding that made it; null for a request no receipt made, whose id is `startId`. */
  origin: ResourceStartRunMetadata | null;
  /** The registered project it is in, or null. */
  codebaseId: string | null;
  /** Null when the stored launch does not read. */
  workflow: string | null;
  itemKey: string | null;
  /** When it was refused; null for a start that waits. */
  refusedAt: string | null;
}

/** A start that waits after a fault stopped its last preparation. */
export interface StartNotPrepared {
  startId: string | null;
  receiptId: string;
  bindingId: string;
  hostId: string;
  /** Null when the stored intent does not read. */
  workflow: string | null;
  reason: string;
  receivedAt: string;
}

export interface IStartsWithoutRunStore {
  /**
   * Every start with no run that is still open: those that wait, the unprepared and preparing in
   * the order they were recorded and then the queued in queue order, and after them the refused
   * ones nothing ended and no later work replaced, the newest first. With `search`, only those the
   * Runs page's search finds, as it finds runs. The file store refuses it: no surface lists its
   * starts.
   */
  listStartsWithoutRun(search?: string): Promise<StartWithoutRun[]>;
  /**
   * The starts on any host that wait after a fault stopped their last preparation, oldest first,
   * each with the reason its put-back stored (`resetStartBindingPreparation`). One a hold keeps
   * now is left out: the hold is then why it waits. So is one that is prepared again by itself,
   * until nobody did so in time (`retryOverdueAt`).
   */
  listStartsNotPrepared(): Promise<StartNotPrepared[]>;
}
