/** The holds a store keeps (`schemas/hold.ts`), as `IResourceStartStore` carries them. */
import type {
  AllowTarget,
  Hold,
  HoldAllow,
  Holds,
  HoldStart,
  HoldTarget,
  SetTarget,
} from '../schemas/hold';

/** What `withdrawHold` removed: the scope's hold with the allows that excepted it, its allows, or nothing. */
export type HoldWithdrawal =
  | { withdrawn: 'hold'; hold: Hold; allows: HoldAllow[] }
  | { withdrawn: 'allow'; allows: HoldAllow[] }
  | { withdrawn: null };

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
   * Hold the item until the item `awaitedKey` names, in the same project, has landed
   * (`readItemCondition`). It is kept beside a hold set with `setHold` and beside other
   * conditions; the same condition set again is kept as it was. One already met writes nothing and
   * is returned as met. Refused (`HoldRefusedError`) as `unknown_item` when the project has no such
   * item, and as `waits_on_itself` when items would wait on each other.
   */
  setItemCondition(input: {
    target: Extract<SetTarget, { scope: 'item' }>;
    awaitedKey: string;
    setBy: string;
    reason: string | null;
  }): Promise<{ hold: Hold; alreadySet: boolean }>;
  /**
   * Remove every condition that is met, judged again under the admission lock, and return them.
   * One removed stays removed, whatever its facts do later.
   */
  liftMetHolds(): Promise<Hold[]>;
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
