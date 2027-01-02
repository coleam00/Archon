/** The holds a store keeps (`schemas/hold.ts`), as `IResourceStartStore` carries them. */
import type {
  AllowTarget,
  Hold,
  HoldAllow,
  Holds,
  HoldStart,
  HoldTarget,
  SetTarget,
  UnmetHoldCause,
} from '../schemas/hold';
import type { PullRequestAnswer } from '../pull-request-read';
import type { WorkflowItem } from '../schemas/workflow-run';

/** What `withdrawHold` removed: the scope's hold with the allows that excepted it, its allows, or nothing. */
export type HoldWithdrawal =
  | { withdrawn: 'hold'; hold: Hold; allows: HoldAllow[] }
  | { withdrawn: 'allow'; allows: HoldAllow[] }
  | { withdrawn: null };

/** What a condition is set to wait for: an item of the same project by its key, or a pull request. */
export type ConditionInput =
  | { kind: 'item_landed'; key: string }
  | { kind: 'pull_request_merged'; pullRequest: string; answer: PullRequestAnswer };

/** A pull request to read, with the credential of the project whose item it is read for. */
export interface DuePullRequest {
  pullRequest: string;
  projectKey: string;
  /** Whether a condition names it itself, and it is not only an item's recorded change. */
  named: boolean;
}

/**
 * What a read changed about how the host's reads of a pull request go: they started to fail, they
 * now need a person, or they work again. `kind` is the failure's, or the one that ended.
 */
export interface PullRequestReadChange {
  to: 'failing' | 'needs_person' | 'recovered';
  kind: string;
}

export interface IHoldStore {
  /** Every hold and allow set. A store without holds reports none. */
  listHolds(): Promise<Holds>;
  /**
   * Hold the scope; a hold already set is kept as it was. Refused (`HoldRefusedError`) on a
   * scope an allow opens: withdraw the allow first. The hold's `setId` names the set in place,
   * for `withdrawHold`'s `expected`.
   */
  setHold(input: {
    target: SetTarget;
    setBy: string;
    reason: string | null;
  }): Promise<{ hold: Hold; alreadySet: boolean }>;
  /**
   * The conditions that need a person: each that can no longer be met, and each that waits for a
   * pull request whose reads keep failing for a cause the forge does not call temporary. With
   * `itemId`, those on that item.
   */
  listUnmetHolds(itemId?: string): Promise<{ hold: Hold; cause: UnmetHoldCause }[]>;
  /**
   * Hold the item until what `until` names is so (`readCondition`). It is kept beside a hold set
   * with `setHold` and beside other conditions; the same condition set again is kept as it was.
   * One already met writes nothing and is returned as met. Refused (`HoldRefusedError`) as
   * `unknown_item` when the project has no awaited item, and as `waits_on_itself` when items would
   * wait on each other. The caller reads a pull request first and gives the `answer`, because no
   * forge is asked under the admission lock.
   */
  setCondition(input: {
    target: Extract<SetTarget, { scope: 'item' }>;
    until: ConditionInput;
    setBy: string;
    reason: string | null;
  }): Promise<{ hold: Hold; alreadySet: boolean }>;
  /**
   * Remove every condition that is met, judged again under the admission lock, and return them.
   * One removed stays removed, whatever its facts do later.
   */
  liftMetHolds(): Promise<Hold[]>;
  /**
   * The pull requests to read now. First, oldest wait first, what a condition waits for, and the
   * recorded change of each item an awaited item has yet to land through: one read less than a
   * minute ago, or backing off after a failure, is left out. Then a few of the recorded changes
   * of other items with no merge, no live step and no end that holds, each at most once an hour.
   * It also forgets every pull request it no longer has a reason to read.
   */
  duePullRequests(now: Date): Promise<DuePullRequest[]>;
  /**
   * Take the read of a due pull request, so one process makes it. False when another took it.
   * A reader that stops before it records one costs a minute.
   */
  claimPullRequestRead(pullRequest: string, now: Date): Promise<boolean>;
  /**
   * Record what a host's read found. `items` are those the pull request is the recorded change
   * of; `change` is what is new about how its reads go, null when nothing is. A failure keeps the
   * last answer, and nothing takes back a merge.
   */
  recordPullRequestRead(
    pullRequest: string,
    answer: PullRequestAnswer,
    now: Date
  ): Promise<{ items: WorkflowItem[]; change: PullRequestReadChange | null }>;
  /**
   * The engine's hold on run `runId`, which ended or is ending without its host process trees
   * confirmed gone: its resource slots and checkout stay occupied, whatever its status, until
   * an operator withdraws it (`withdrawHold({ scope: 'run', runId })`). Set before the run's
   * terminal write, so no admission sees the run ended and unheld. A hold already set on the
   * run is kept as it was. Every store keeps run holds, the file store too.
   */
  setRunHold(runId: string, reason: string): Promise<Hold>;
  /**
   * Except the scope from every broader hold that keeps it now, one allow per hold. Refused
   * (`HoldRefusedError`) when the scope is held itself, no broader hold keeps it, or one that
   * does is a condition: no allow excepts a condition.
   */
  allowHold(input: {
    target: AllowTarget;
    setBy: string;
    reason: string | null;
  }): Promise<{ allows: HoldAllow[]; alreadySet: boolean }>;
  /**
   * Remove what the scope has set: its hold, with the allows that except it, or its allows. A
   * condition goes only when `expected` names it. With `expected`, only the hold or condition of
   * the scope whose `setId` is `expected.setId`; otherwise nothing is withdrawn (`withdrawn: null`). A caller that set a hold
   * withdraws it this way, so a hold set again by someone else in between is kept.
   */
  withdrawHold(target: HoldTarget, expected?: { setId: string }): Promise<HoldWithdrawal>;
  /** The holds that keep a new start in its project on its item now (`keepingHolds`). */
  holdsKeeping(start: HoldStart): Promise<Hold[]>;
}
