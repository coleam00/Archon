/**
 * What the next drain decides about each queued start (`decideHostStarts`), as a store reports it:
 * the starts it admits, and what holds the others.
 */
import type { UsageLimit } from '../provider-usage-limits';
import type { StartBlocker } from '../resource-start-store';

/**
 * A queued start that a provider's usage limit holds now, as the next drain of its host
 * decides it (`decideHostStarts`), with that limit. `queuedAt` is null where the store records
 * no time.
 */
export interface UsageLimitedStart {
  requestId: string;
  resource: string;
  hostId: string;
  workflow: string;
  /** The codebase its launch runs in: the start's project when it names no item. */
  codebaseId: string;
  itemId: string | null;
  queuedAt: string | null;
  usageLimit: UsageLimit;
}

/**
 * A queued start that waits for runs now, as the next drain of its host decides it
 * (`decideHostStarts`): what they hold, and every run whose end it waits for.
 */
export interface RunHeldStart {
  requestId: string;
  resource: string;
  holds: Exclude<StartBlocker['holds'], 'turn'>;
  runs: readonly string[];
}

/** The reports of the next drain's decision; none takes admission's lock or writes. */
export interface IDrainReportStore {
  /**
   * Every queued start a provider's usage limit holds now, in no particular order, as the next
   * drain decides it: none while the install hold is set, since the drain admits nothing then.
   */
  listUsageLimitedStarts(): Promise<UsageLimitedStart[]>;
  /**
   * The queued starts that wait for a run now, in no particular order, as the next drain decides
   * them, each with the runs it waits for. The blocker a request stores is only what it queued
   * behind. One a hold, a usage limit or the run limit keeps is not listed.
   */
  listRunHeldStarts(): Promise<RunHeldStart[]>;
  /**
   * The ids of the queued requests their host's next drain would admit now, in no particular
   * order: admission's own decision, so a request anything holds, an unfinished run among them,
   * is not one.
   */
  listDrainableStarts(): Promise<string[]>;
}
