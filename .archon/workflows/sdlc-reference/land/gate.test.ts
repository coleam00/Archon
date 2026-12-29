// Run with `bun test ./.archon/workflows/sdlc-reference`. It needs no Archon, forge or model.
import { expect, test } from 'bun:test';
import { type Checks, decide, type Facts } from '../.shared/gate.ts';

const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);

type Unit = Checks['units'][number];
const unit = (result: Unit['result'], state: Unit['state']): Unit => ({
  unit: { kind: 'check', id: '1', name: 'unit' },
  nativeState: 'completed',
  phase: 'completed',
  nativeResult: result,
  result,
  state,
});

function checks(
  units: Unit[],
  more: Partial<Checks> = {}
): Extract<Facts['proof'], { by: 'checks' }> {
  const counts = { total: units.length, green: 0, red: 0, pending: 0, gated: 0, unknown: 0 };
  const summary = { state: units[0]?.state ?? ('none' as const), counts };
  const required = { units: [], summary: { state: 'none' as const, counts } };
  return { by: 'checks', checks: { units, summary, required, ...more } };
}
const passed = checks([unit('success', 'green')]);

/** A reviewed, green pull request nobody has approved for landing yet. */
const facts = (change: Partial<Facts> = {}, pr: Partial<Facts['pr']> = {}): Facts => ({
  pr: { state: 'open', base: 'main', is_draft: false, head: HEAD, ...pr },
  baseBranch: 'main',
  mergeable: 'clean',
  proof: passed,
  reviews: [{ result: { outcome: 'approve', head: HEAD }, asks: [] }],
  landings: [],
  ...change,
});
const answer = (option: string) => [{ answer: { option } }];
/** A land run that asked about these problems, and an operator answered `land`. */
const asked = (problems: string[], head = HEAD): Facts['landings'][number] => ({
  result: { outcome: 'ask', head, problems },
  asks: answer('land'),
});

test('a reviewed, green, clean pull request is ready and still waits for an operator', () => {
  expect(decide(facts())).toEqual({
    state: 'ready',
    problems: [],
    operator_approved: false,
    accepted: [],
  });
});

test.each<[string, Facts]>([
  [
    'the review approved an older commit',
    facts({ reviews: [{ result: { outcome: 'approve', head: OLD }, asks: [] }] }),
  ],
  [
    'the last review sent it back',
    facts({
      reviews: [...facts().reviews, { result: { outcome: 'return', head: HEAD }, asks: [] }],
    }),
  ],
  ['it conflicts', facts({ mergeable: 'conflict' })],
  ['it targets another branch', facts({}, { base: 'release' })],
  ['a check failed', facts({ proof: checks([unit('failure', 'red')]) })],
  ['every check was skipped', facts({ proof: checks([unit('skipped', 'green')]) })],
  ['there are no checks', facts({ proof: checks([]) })],
  ['the project command failed', facts({ proof: { by: 'command', passed: false, head: HEAD } })],
  [
    'the project command ran on another commit',
    facts({ proof: { by: 'command', passed: true, head: OLD } }),
  ],
])('blocked when %s', (_, given) => {
  const decision = decide(given);
  expect(decision.state).toBe('blocked');
  expect(decision.problems).toHaveLength(1);
});

test('waits for checks that run, and for the checks a draft may have skipped', () => {
  expect(decide(facts({ proof: checks([unit(null, 'pending')]) })).state).toBe('waiting');
  expect(decide(facts({}, { is_draft: true })).state).toBe('waiting');
});

test('an answer counts only for the commit it was given on', () => {
  const landed = (head: string) => decide(facts({ landings: [asked([], head)] }));
  expect(landed(HEAD).operator_approved).toBe(true);
  expect(landed(OLD).operator_approved).toBe(false);

  const taken = (head: string) =>
    decide(facts({ reviews: [{ result: { outcome: 'ask', head }, asks: answer('take-as-is') }] }));
  expect(taken(HEAD).state).toBe('ready');
  expect(taken(OLD).state).toBe('blocked');
});

test.each<[string, Facts['proof']]>([
  ['a failed check', checks([unit('failure', 'red')])],
  ['no checks', checks([])],
  ['unknown required checks', checks([unit('success', 'green')], { required: null })],
  ['a failed project command', { by: 'command', passed: false, head: HEAD }],
])('`land` settles an ask about %s', (_, proof) => {
  const { problems } = decide(facts({ proof }));
  expect(problems).toHaveLength(1);
  expect(decide(facts({ proof, landings: [asked(problems)] }))).toEqual({
    state: 'ready',
    problems: [],
    operator_approved: true,
    accepted: problems,
  });
  expect(decide(facts({ proof, landings: [asked(problems, OLD)] })).state).toBe('blocked');
});

test('`land` accepts only what the ask was about', () => {
  // Asked when no check had run, then one failed.
  const failed = checks([unit('failure', 'red')]);
  const before = decide(facts({ proof: checks([]) })).problems;
  expect(decide(facts({ proof: failed, landings: [asked(before)] })).state).toBe('blocked');
  // Accepted, but another check still runs: wait for it.
  const running = checks([unit('failure', 'red'), unit(null, 'pending')]);
  const accepted = [asked(decide(facts({ proof: failed })).problems)];
  expect(decide(facts({ proof: running, landings: accepted })).state).toBe('waiting');
});

test.each<[string, Partial<Facts>, Partial<Facts['pr']>]>([
  ['a closed pull request', {}, { state: 'closed' }],
  ['a wrong base branch', {}, { base: 'release' }],
  ['a conflict', { mergeable: 'conflict' }, {}],
  ['an unreviewed head', { reviews: [] }, {}],
])('`land` never settles %s', (_, change, pr) => {
  const { problems } = decide(facts(change, pr));
  expect(problems).toHaveLength(1);
  const again = decide(facts({ ...change, landings: [asked(problems)] }, pr));
  expect(again).toMatchObject({ state: 'blocked', problems, accepted: [] });
});

test('a pull request someone merged already is merged, whatever else holds', () => {
  expect(decide(facts({ reviews: [], mergeable: 'unknown' }, { state: 'merged' })).state).toBe(
    'merged'
  );
});
