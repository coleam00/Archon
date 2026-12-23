/**
 * Who may work in a checkout. A run holds its checkout from the decision that admits it until
 * it is terminal, at any age, and after that while a run hold keeps it (its host process trees
 * were not confirmed gone). Every store decides a pending run's claim, a failed run's resume
 * and a cancelled fan-out child's recovery with these functions, under its admission lock and
 * in the write that moves the run, so nothing checks the checkout afterwards. The rule reads
 * runs, start requests and run holds.
 */
import {
  atCheckout,
  checkoutKeys,
  pathCheckout,
  type CheckoutPath,
  type ReusableCheckout,
} from './checkout-keys';
import { holdsItem } from './item-hold';
import type { PreparedWorkflowLaunch } from './schemas/prepared-launch';
import { readSubrunMetadata } from './schemas/run-metadata';
import type { WorkflowRun } from './schemas/workflow-run';

/** What the checkout rule reads of a run: its item span, and whether a run hold keeps it. */
export type CheckoutHoldingRun = Parameters<typeof holdsItem>[0] & {
  /** A run hold names the run (`setRunHold`). */
  held: boolean;
};

/**
 * Whether a run holds its checkout: admitted and not terminal, the same span it holds its item
 * for, or kept by a run hold after it ended, since its commands may still write there. A
 * pending run nothing admitted holds nothing, so a start that died before its claim blocks no
 * path. A failed run nobody holds holds nothing for a start, so `--branch` can reuse its
 * worktree; removal is stricter (the checkout lease in @archon/isolation).
 */
export function holdsCheckout(run: CheckoutHoldingRun): boolean {
  return holdsItem(run) || run.held;
}

/** A live or held run that may hold a checkout, with its admitted request's launch when that reads. */
export interface CheckoutCandidate
  extends Pick<WorkflowRun, 'id' | 'status' | 'working_path'>,
    CheckoutHoldingRun {
  launch?: PreparedWorkflowLaunch;
}

/**
 * The ids of the runs among `candidates` that hold the checkout `at`, in any of its spellings,
 * in their order. A run's recorded path says where it works. An admitted run with none yet is
 * kept off `at` by the branch its launch names, through the registered worktrees (`reusable`).
 */
export function checkoutHolderIds(
  at: CheckoutPath,
  candidates: readonly CheckoutCandidate[],
  reusable: readonly ReusableCheckout[]
): string[] {
  return candidates
    .filter(
      run =>
        holdsCheckout(run) &&
        (run.working_path === null
          ? hasPath(checkoutKeys(run.launch, null, reusable), at)
          : atCheckout(run.working_path, at))
    )
    .map(run => run.id);
}

const hasPath = (keys: ReadonlySet<string>, at: CheckoutPath): boolean =>
  at.spellings.some(spelling => keys.has(pathCheckout(spelling)));

/** What the rule reads of a run and its ancestors to tell whether two runs share by design. */
export type CheckoutRun = Pick<WorkflowRun, 'id' | 'parent_run_id' | 'working_path' | 'metadata'>;

/**
 * Another run holds the checkout, or the run may have it. `heldByCaller`: the holder is the
 * run that started this one from a node, or one of its ancestors, so waiting would never end.
 */
export type CheckoutDecision =
  | { heldBy: string; heldByCaller: boolean }
  /** `shared`: a run it shares its checkout with works there too, or can again. */
  | { heldBy?: undefined; shared: boolean };

/**
 * Whether run `id` may work at `path` beside `holders` (`checkoutHolderIds`). `runs` has the
 * run, the holders, `callerRunId` and all their ancestors. A run that `alreadyHolds` its
 * checkout (it is paused, or was admitted with it recorded) is not decided again: a run that
 * joined it there declared `mutates_checkout: false`.
 */
export function decideCheckout(input: {
  id: string;
  path: CheckoutPath;
  holders: readonly string[];
  runs: ReadonlyMap<string, CheckoutRun>;
  alreadyHolds: boolean;
  /** The run whose node started this one in the foreground (`CheckoutUse.callerRunId`). */
  callerRunId?: string;
}): CheckoutDecision {
  const { id, path, runs } = input;
  const others = input.holders.filter(holder => holder !== id);
  if (!input.alreadyHolds) {
    const heldBy = others.find(holder => !sharesCheckout(id, holder, path, runs));
    if (heldBy !== undefined) {
      const caller = input.callerRunId === undefined ? [] : lineage(input.callerRunId, runs);
      return { heldBy, heldByCaller: caller.some(run => run.id === heldBy) };
    }
  }
  const ancestors = lineage(id, runs).slice(1);
  return {
    shared:
      others.length > 0 || ancestors.some(ancestor => atCheckout(ancestor.working_path, path)),
  };
}

/**
 * Whether run `other` never keeps run `id` out of `path` (`shareByDesign`). The slot a sub-run
 * takes for its own `resource:` asks this too: its parent holds the checkout until the sub-run
 * ends, so waiting for the parent would never end.
 */
export function sharesCheckout(
  id: string,
  other: string,
  path: CheckoutPath,
  runs: ReadonlyMap<string, CheckoutRun>
): boolean {
  return shareByDesign(path, lineage(id, runs), lineage(other, runs));
}

/** The run, then its ancestors, nearest first. */
function lineage(id: string, runs: ReadonlyMap<string, CheckoutRun>): CheckoutRun[] {
  const line: CheckoutRun[] = [];
  let run = runs.get(id);
  while (run && !line.includes(run)) {
    line.push(run);
    run = run.parent_run_id ? runs.get(run.parent_run_id) : undefined;
  }
  return line;
}

/**
 * Whether two runs work in one checkout by the author's choice: one is the other's ancestor
 * (#2121), or they are, or descend from, children of one `fan_out` node on that path (#2777).
 * Children of separate `workflow:` nodes are not, and exclude each other.
 */
function shareByDesign(
  path: CheckoutPath,
  a: readonly CheckoutRun[],
  b: readonly CheckoutRun[]
): boolean {
  const [runA, runB] = [a[0], b[0]];
  if (a.some(run => run.id === runB?.id) || b.some(run => run.id === runA?.id)) return true;
  return a.some(run => {
    const fanOut = fanOutOf(run, path);
    if (!fanOut || b.some(peer => peer.id === run.id)) return false;
    return b.some(peer => {
      const other = fanOutOf(peer, path);
      return other?.parentRunId === fanOut.parentRunId && other.nodeId === fanOut.nodeId;
    });
  });
}

/** The `fan_out` node that started the run at `path`; undefined for any other run. */
export function fanOutOf(
  run: CheckoutRun,
  path: CheckoutPath
): { parentRunId: string; nodeId: string } | undefined {
  const { parentNodeId, childIndex } = readSubrunMetadata(run.metadata);
  return atCheckout(run.working_path, path) &&
    run.parent_run_id &&
    parentNodeId !== undefined &&
    childIndex !== undefined
    ? { parentRunId: run.parent_run_id, nodeId: parentNodeId }
    : undefined;
}
