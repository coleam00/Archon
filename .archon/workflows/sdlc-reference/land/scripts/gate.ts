// Reads every fact the land gate needs, now, and prints the decision `decide` makes of them.
// An agent could read the same facts, but each has one right answer and a wrong merge cannot
// be taken back, so code reads them.
import { emit, forge, input } from 'archon:script';
import { type Checks, decide, type Facts } from '../../.shared/gate.ts';

const build = JSON.parse(input('build'));
const url: string = build?.pull_request ?? '';
const resolved = forge('resolve', { remote: url, web: true });
if (resolved.kind !== 'resolved' || resolved.subject?.kind !== 'pr')
  throw new Error(`The last build of this item names no pull request: '${url}'.`);
const ref = { repo: resolved.repo, number: resolved.subject.number };

const view = forge('pr.view', { selector: { kind: 'number', ref } });
if (!view?.pr.head_revision) throw new Error(`The forge gave no head commit for ${url}.`);
const head = view.pr.head_revision;

const mergeable = forge('pr.merge-state', { ref }).mergeable;
// The forge works this out after each push. Failing here lets the node's `retry` read again.
if (view.pr.state === 'open' && mergeable === 'unknown')
  throw new Error(`The forge does not know yet whether ${url} merges.`);

// `validation` is empty when the project sets no validation command: that node was skipped.
const validation = JSON.parse(input('validation') || 'null');
const readChecks = (): Checks => forge('checks.state', { ref, revision: head });
const proof: Facts['proof'] = validation
  ? { by: 'command', ...validation }
  : { by: 'checks', checks: readChecks() };

const decision = decide({
  pr: { ...view.pr, head },
  baseBranch: process.env.BASE_BRANCH ?? '',
  mergeable,
  proof,
  reviews: JSON.parse(input('reviews')),
  landings: JSON.parse(input('landings')),
});
// Many projects start checks only when a pull request leaves draft. Let the node's `retry` read
// again after a moment, so that what counts is what the checks say then.
if (decision.state === 'draft') {
  forge('pr.ready', { ref });
  throw new Error(`${url} just left draft. Its checks are read again.`);
}

// Whether these checks say anything about the change is the judge's to decide.
const proved_by =
  proof.by === 'command'
    ? ['validate_command']
    : proof.checks.units.filter(unit => unit.result === 'success').map(unit => unit.unit.name);
// Why the required checks are unknown, for the judge's question. Empty when they are known.
const required_unknown_reason =
  proof.by === 'checks' ? (proof.checks.requiredUnknownReason ?? '') : '';
emit({ ...decision, proved_by, required_unknown_reason, pull_request: url, ref, head });
