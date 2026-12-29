/**
 * The events the GitHub source plugin makes from what it reads to observe an open wait,
 * each with the key that makes it one delivery. Built in a fixed key order, so the same
 * state digests the same on every pass.
 */
import { createHash } from 'node:crypto';
import {
  type ChecksObservation,
  type CommitChecksObservation,
  type ForgeEvent,
  type PrReviewsObservation,
  settledChecks,
} from '@archon/forge';
import { reviewState } from './normalize-event';

export interface ObservedEvent {
  key: string;
  event: ForgeEvent;
}

/** The `check.changed` event a webhook would have carried for each check on the commit. */
export function commitCheckEvents(observed: CommitChecksObservation): ObservedEvent[] {
  const repo = { host: observed.repo.host, path: observed.repo.path };
  return observed.units.map(unit => ({
    key: `check:${repo.host}/${repo.path}@${observed.revision}:${unit.unit.kind}:${unit.unit.id}:${unit.phase}:${unit.nativeResult ?? ''}`,
    event: {
      kind: 'check.changed',
      action: 'changed',
      repo,
      revision: observed.revision,
      unit: { kind: unit.unit.kind, id: unit.unit.id, name: unit.unit.name },
      nativeState: unit.nativeState,
      phase: unit.phase,
      nativeResult: unit.nativeResult,
      result: unit.result,
      // A check event names no subject; no binding field reads its pull requests.
      pullRequests: [],
    },
  }));
}

/**
 * The `checks.settled` event no webhook carries, once a commit's checks have settled, with
 * the checks the pull request's base requires; none before. `revision` is the commit read,
 * so it meets only a wait about that commit.
 */
/**
 * The settled state of a set of checks as one digest of each check's outcome, so the same
 * state observed again, in any order, is one delivery. A check run counts by its id, so a
 * rerun (new ids on GitHub) settles as a new one. A commit status counts by its case-folded
 * context, as GitHub folds it: a reporter that posts the same result again makes a new
 * status id, not a new state.
 */
function outcomeDigest(units: ChecksObservation['units']): string {
  const outcomes = units.map(unit =>
    unit.unit.kind === 'check'
      ? `check:${unit.unit.id}:${unit.nativeResult ?? ''}`
      : `commit_status:${unit.unit.name.toLowerCase()}:${unit.nativeResult ?? ''}`
  );
  return createHash('sha256').update(outcomes.sort().join('\n')).digest('hex');
}

export function prCheckEvents(observed: ChecksObservation): ObservedEvent[] {
  const result = settledChecks(observed);
  if (result === null) return [];
  const pr = {
    repo: { host: observed.ref.repo.host, path: observed.ref.repo.path },
    number: observed.ref.number,
  };
  const digest = outcomeDigest(observed.units);
  return [
    {
      key: `checks-settled:${pr.repo.host}/${pr.repo.path}#${String(pr.number)}@${observed.revision}:${result}:${digest}`,
      event: {
        kind: 'checks.settled',
        action: 'settled',
        pr,
        revision: observed.revision,
        result,
      },
    },
  ];
}

/**
 * The `branch.checks.settled` event no webhook carries, once the checks read for a branch have
 * settled green, with the checks the branch requires. A wait about a branch waits for green,
 * so a commit still pending or cancelled, settled red or gated, or with no checks at all, makes
 * none and the wait stays open. `revision` is the commit that answered, which may not be
 * the head, so another commit reads as a new state.
 */
export function branchCheckEvents(observed: CommitChecksObservation): ObservedEvent[] {
  const result = settledChecks(observed);
  if (result !== 'green' || observed.branch === null) return [];
  const repo = { host: observed.repo.host, path: observed.repo.path };
  return [
    {
      key: `branch-checks-settled:${repo.host}/${repo.path}@${observed.branch}:${observed.revision}:${result}:${outcomeDigest(observed.units)}`,
      event: {
        kind: 'branch.checks.settled',
        action: 'settled',
        repo,
        branch: observed.branch,
        revision: observed.revision,
        result,
      },
    },
  ];
}

/** The `review.changed` event a webhook would have carried for each submitted or dismissed review. */
export function reviewEvents(observed: PrReviewsObservation): ObservedEvent[] {
  const pr = {
    repo: { host: observed.ref.repo.host, path: observed.ref.repo.path },
    number: observed.ref.number,
  };
  const events: ObservedEvent[] = [];
  for (const item of observed.items) {
    // A pending review is not submitted yet; a webhook would not have carried it.
    if (item.kind !== 'review' || item.state === null || /^pending$/i.test(item.state)) continue;
    const nativeState = item.state.toLowerCase();
    const action = nativeState === 'dismissed' ? 'dismissed' : 'submitted';
    events.push({
      key: `review:${pr.repo.host}/${pr.repo.path}#${String(pr.number)}:${item.id}:${action}`,
      event: {
        kind: 'review.changed',
        action,
        pr,
        review: {
          id: item.id,
          state: reviewState(nativeState),
          nativeState,
          commit: item.commit,
          author: item.author,
        },
      },
    });
  }
  return events;
}
