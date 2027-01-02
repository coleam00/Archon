/**
 * The store reads behind the run list (the `runList` operation, `archon workflow runs`), and the
 * one order they share: newest start first, then highest id. The SQL stores state that order in
 * SQL and the file store with `isAfterPosition`; the store conformance suite holds them together.
 */
import type { AttentionRead } from './schemas/attention-degraded';
import type { ItemPullRequest } from './schemas/item-pull-request';
import type { WorkflowRunStatus } from './schemas/workflow-run';
import type { ListedWorkflowRun, RunCounts } from './schemas/workflow-run-listing';

/**
 * A run's place in the order. `startedAt` is the store's own text at the full precision it
 * holds, not a parsed `Date`: PostgreSQL holds microseconds, and a `Date` would drop them and
 * repeat or skip runs at a page's edge. Each store spells it at one width, so it sorts as text.
 */
export interface RunPosition {
  startedAt: string;
  id: string;
}

/** Whether `position` comes after `mark` in the order: an earlier start, or the same with a lower id. */
export function isAfterPosition(position: RunPosition, mark: RunPosition): boolean {
  return position.startedAt === mark.startedAt
    ? position.id < mark.id
    : position.startedAt < mark.startedAt;
}

/** A listed run's row, with the key of the project its item is in and the item's pull request. */
export type ListedRunRow = ListedWorkflowRun & {
  item_project_key: string | null;
  item_pull_request: ItemPullRequest | null;
};

/** How many rows a list of runs or limit waits gives: without `limit`, and at most. */
export const RUN_LIST_LIMIT = { default: 20, max: 500 } as const;

/** One listed run and its place; a run that could not be read keeps its place. */
export interface ListedRunRead {
  position: RunPosition;
  run: AttentionRead<ListedRunRow>;
}

/** A page of the runs in some statuses (absent: every status), or the runs with these ids. */
export type RunListQuery =
  | {
      /** One project's runs; absent, the whole install's. */
      codebaseId?: string;
      statuses?: readonly WorkflowRunStatus[];
      /** Only the runs after this place. */
      after?: RunPosition;
      limit: number;
    }
  | { ids: readonly string[] };

/** A failed run nobody took over, by what decides whether it is still open. */
export interface OpenRunCandidate {
  position: RunPosition;
  /** The item its own row records; a sub-run is on its root's item. */
  itemId: string | null;
  parentRunId: string | null;
  /** Whether its item was ever ended. False needs no further read: the run is open. */
  itemHasEnd: boolean;
}

/** `after` is not a place this store can read. */
export class RunListCursorError extends Error {
  constructor(options?: ErrorOptions) {
    super('Invalid or foreign run list position', options);
    this.name = 'RunListCursorError';
  }
}

export interface IRunListStore {
  /** The runs `query` names, in the one order. Throws `RunListCursorError` for a foreign `after`. */
  listRuns(query: RunListQuery): Promise<ListedRunRead[]>;
  /**
   * How many runs the scope has in each status. A run whose status cannot be read, or is one
   * this build does not know, counts in `all` only.
   */
  countRuns(scope: { codebaseId?: string }): Promise<RunCounts>;
  /**
   * Every failed run no other run adopted or superseded, in the one order. Paused and cancelled
   * runs are left out by design: they are live, or already judged.
   */
  listOpenRunCandidates(scope: { codebaseId?: string }): Promise<OpenRunCandidate[]>;
}
