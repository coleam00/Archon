// The land stage's gate: facts in, decision out. This file reads nothing and calls nothing,
// so `land/gate.test.ts` checks every rule without a forge, a run or a model.
// `land/scripts/gate.ts` gathers the facts. The import below is a type and is gone at run time.
import type { ForgeOperations } from 'archon:script';

type PullRequest = NonNullable<ForgeOperations['pr.view']['result']>['pr'];
type MergeState = ForgeOperations['pr.merge-state']['result'];
export type Checks = Pick<
  ForgeOperations['checks.state']['result'],
  'units' | 'required' | 'requiredUnknownReason' | 'approvalPending' | 'runsPending'
>;

/** One completed run in a `history_of` input: what it returned, and how its asks were answered. */
export interface Round<Outcome extends string, More = unknown> {
  result: ({ outcome: Outcome; head: string } & More) | null;
  asks: { answer: { option: string | null } | null }[];
}

export interface Facts {
  pr: Pick<PullRequest, 'state' | 'base' | 'is_draft'> & { head: string };
  baseBranch: string;
  mergeable: MergeState['mergeable'];
  /** What proves the change: the forge's checks at its head, or the project's own command. */
  proof: { by: 'checks'; checks: Checks } | { by: 'command'; passed: boolean; head: string };
  reviews: Round<'approve' | 'return' | 'replan' | 'ask'>[];
  landings: Round<'merged' | 'waiting' | 'return' | 'ask', { problems: string[] }>[];
}

export interface Decision {
  /**
   * - `merged`: it is merged already, by an earlier run or by hand.
   * - `blocked`: `problems` says what is wrong.
   * - `draft`: only its checks are left to read, and it must leave draft before they count.
   * - `waiting`: nothing is wrong, but its checks have not finished.
   * - `ready`: every fact a merge needs holds.
   */
  state: 'merged' | 'blocked' | 'draft' | 'waiting' | 'ready';
  problems: string[];
  /** An operator answered `land` to an ask about exactly this head. */
  operator_approved: boolean;
  /** Problems with the proof that still hold, but that the operator was asked about and accepted. */
  accepted: string[];
}

export function decide(facts: Facts): Decision {
  const { pr, landings } = facts;
  const asked = landings.filter(run => run.asks.length > 0).at(-1);
  const operator_approved = answered(asked, pr.head, 'land');
  const decision = { problems: [], operator_approved, accepted: [] };
  if (pr.state === 'merged') return { ...decision, state: 'merged' };

  // What `land` can settle is decided here and nowhere else: never what `blockers` finds, and
  // what `unproved` finds only when the ask named it. A check that failed since is new.
  const problems = blockers(facts);
  if (problems.length === 0 && pr.is_draft) return { ...decision, state: 'draft' };

  const known = operator_approved ? (asked?.result?.problems ?? []) : [];
  const missing = unproved(facts);
  const accepted = missing.filter(problem => known.includes(problem));
  problems.push(...missing.filter(problem => !known.includes(problem)));
  const state = problems.length > 0 ? 'blocked' : running(facts) ? 'waiting' : 'ready';
  return { state, problems, operator_approved, accepted };
}

/** What `finish` does with the gate's state and the judge's outcome, null when it was skipped. */
export function next(
  state: Exclude<Decision['state'], 'draft'>,
  judged: 'merge' | 'return' | 'ask' | null
): 'merged' | 'waiting' | 'merge' | 'return' | 'ask' | 'refuse' {
  if (state === 'merged' || state === 'waiting') return state;
  if (judged === 'return' || judged === 'ask') return judged;
  // The judge is a model. Whatever it says, only a ready change merges.
  return judged === 'merge' && state === 'ready' ? 'merge' : 'refuse';
}

/** Every ask the run left about this head was answered with `option`. */
function answered(run: Round<string> | undefined, head: string, option: string): boolean {
  if (run?.result?.head !== head || run.asks.length === 0) return false;
  return run.asks.every(ask => ask.answer?.option === option);
}

/** What someone must change before this stage can go on. An answer alone changes none of it. */
function blockers({ pr, baseBranch, mergeable, proof, reviews }: Facts): string[] {
  const problems: string[] = [];
  if (pr.state === 'closed') problems.push('The pull request is closed without being merged.');
  if (pr.base !== baseBranch)
    problems.push(`It targets ${pr.base}, not the base branch ${baseBranch}.`);
  if (mergeable === 'conflict') problems.push(`It conflicts with ${pr.base}.`);

  const review = reviews.at(-1);
  const approved = review?.result?.outcome === 'approve' && review.result.head === pr.head;
  if (!approved && !answered(review, pr.head, 'take-as-is'))
    problems.push(
      `No review approved its head ${pr.head}. The last review looked at ${review?.result?.head ?? 'nothing'}.`
    );

  if (proof.by === 'command') return problems;
  const { required, approvalPending, runsPending } = proof.checks;
  // A finished check that asks for an action sets `approvalPending` too. It has no run to
  // approve, and `unproved` reports it. Known limit: beside other CI that still runs, the two
  // look the same, and this names a waiting run until that CI ends.
  const runWaits = approvalPending === true && runsPending === true;
  if (runWaits) problems.push('A CI run waits for a maintainer to approve it on the forge.');
  // The engine calls checks settled only when it knows the required ones and the open runs.
  // Without that no event would ever end a wait.
  const awaitable = required !== null && typeof runsPending === 'boolean';
  if (!runWaits && !pr.is_draft && !awaitable && isRunning(proof.checks))
    problems.push('Checks still run, and the forge cannot say when all of them have finished.');
  return problems;
}

/** What is missing from the proof that this head works. */
function unproved({ pr, proof }: Facts): string[] {
  if (proof.by === 'command') {
    if (proof.head !== pr.head)
      return [`The validation command ran on ${proof.head}, not on its head ${pr.head}.`];
    return proof.passed ? [] : ['The validation command failed at its head.'];
  }
  const { units, required, approvalPending, runsPending } = proof.checks;
  // The id tells two checks of one name apart, and the judge needs it to read the log.
  const problems = units
    .filter(({ state }) => state !== 'green' && state !== 'pending')
    .map(({ unit, state }) => `The ${unit.kind} ${unit.name} (${unit.id}) is ${state}.`);
  // Without the reason, which can differ at each read: `land` accepts a problem by its text.
  if (required === null) problems.push('The forge could not say which checks are required.');
  if (approvalPending && typeof runsPending !== 'boolean')
    problems.push('An approval is pending, and the forge could not say whether a CI run waits for it.');
  // A skipped check counts as green on the forge, but it tested nothing.
  const passed = units.some(({ result }) => result === 'success');
  if (problems.length === 0 && !passed && !isRunning(proof.checks))
    problems.push('No check that ran proves the change.');
  return problems;
}

const running = ({ proof }: Facts): boolean => proof.by === 'checks' && isRunning(proof.checks);

function isRunning({ units, required, runsPending }: Checks): boolean {
  const listed = [...units, ...(required?.units ?? [])];
  return runsPending === true || listed.some(({ state }) => state === 'pending');
}
