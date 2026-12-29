// The land stage's gate: facts in, decision out. This file reads nothing and calls nothing,
// so `land/gate.test.ts` checks every rule without a forge, a run or a model.
// `land/scripts/gate.ts` gathers the facts. The import below is a type and is gone at run time.
import type { ForgeOperations } from 'archon:script';

type PullRequest = NonNullable<ForgeOperations['pr.view']['result']>['pr'];
type MergeState = ForgeOperations['pr.merge-state']['result'];
export type Checks = Pick<
  ForgeOperations['checks.state']['result'],
  'units' | 'summary' | 'required' | 'requiredUnknownReason' | 'approvalPending' | 'runsPending'
>;

/** One completed run in a `history_of` input: what it returned, and how its asks were answered. */
export interface Round<Outcome extends string> {
  result: { outcome: Outcome; head: string } | null;
  asks: { answer: { option: string | null } | null }[];
}

export interface Facts {
  pr: Pick<PullRequest, 'state' | 'base' | 'is_draft'> & { head: string };
  baseBranch: string;
  mergeable: MergeState['mergeable'];
  /** What proves the change: the forge's checks at its head, or the project's own command. */
  proof: { by: 'checks'; checks: Checks } | { by: 'command'; passed: boolean; head: string };
  reviews: Round<'approve' | 'return' | 'replan' | 'ask'>[];
  landings: Round<'merged' | 'waiting' | 'return' | 'ask'>[];
}

export interface Decision {
  /**
   * - `merged`: it is merged already, by an earlier run or by hand.
   * - `ready`: every fact a merge needs holds.
   * - `blocked`: `problems` says what does not.
   * - `waiting`: nothing is wrong, but its checks have not finished.
   */
  state: 'merged' | 'ready' | 'blocked' | 'waiting';
  problems: string[];
  /** An operator answered `land` to an ask about exactly this head. */
  operator_approved: boolean;
}

export function decide(facts: Facts): Decision {
  const { pr, reviews, landings } = facts;
  const operator_approved = answered(
    landings.filter(run => run.asks.length > 0).at(-1),
    pr.head,
    'land'
  );
  if (pr.state === 'merged') return { state: 'merged', problems: [], operator_approved };

  const problems: string[] = [];
  if (pr.state === 'closed') problems.push('The pull request is closed without being merged.');
  if (pr.base !== facts.baseBranch)
    problems.push(`It targets ${pr.base}, not the base branch ${facts.baseBranch}.`);
  if (facts.mergeable === 'conflict') problems.push(`It conflicts with ${pr.base}.`);

  const review = reviews.at(-1);
  const approved = review?.result?.outcome === 'approve' && review.result.head === pr.head;
  if (!approved && !answered(review, pr.head, 'take-as-is'))
    problems.push(
      `No review approved its head ${pr.head}. The last review looked at ${review?.result?.head ?? 'nothing'}.`
    );

  const proof = judgeProof(facts);
  problems.push(...proof.problems);
  if (problems.length > 0) return { state: 'blocked', problems, operator_approved };
  return { state: proof.pending ? 'waiting' : 'ready', problems, operator_approved };
}

/** Every ask the run left about this head was answered with `option`. */
function answered(run: Round<string> | undefined, head: string, option: string): boolean {
  if (run?.result?.head !== head || run.asks.length === 0) return false;
  return run.asks.every(ask => ask.answer?.option === option);
}

function judgeProof({ pr, proof }: Facts): { problems: string[]; pending: boolean } {
  if (proof.by === 'command') {
    const problems = [];
    if (proof.head !== pr.head)
      problems.push(`The validation command ran on ${proof.head}, not on its head ${pr.head}.`);
    else if (!proof.passed) problems.push('The validation command failed at its head.');
    return { problems, pending: false };
  }
  const { units, summary, required, requiredUnknownReason, approvalPending, runsPending } =
    proof.checks;
  const red = units.filter(unit => unit.state === 'red').map(unit => unit.unit.name);
  if (red.length > 0) return { problems: [`Checks failed: ${red.join(', ')}.`], pending: false };
  if (approvalPending)
    return { problems: ['A check waits for a maintainer to approve its run.'], pending: false };
  if (required === null)
    return {
      problems: [
        `The forge could not say which checks are required: ${requiredUnknownReason ?? 'no reason given'}.`,
      ],
      pending: false,
    };
  // Many projects skip checks on a draft. The script takes a draft out of draft, so what
  // counts is what the checks say after that.
  const unfinished = [summary.state, required.summary.state].includes('pending');
  if (pr.is_draft || unfinished || runsPending) return { problems: [], pending: true };
  // A skipped check counts as green on the forge, but it tested nothing.
  if (summary.state !== 'green' || !units.some(unit => unit.result === 'success'))
    return { problems: ['No check that ran proves the change.'], pending: false };
  return { problems: [], pending: false };
}
