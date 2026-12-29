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

function checks(units: Unit[], more: Partial<Checks> = {}): Facts['proof'] {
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

test('a reviewed, green, clean pull request is ready and still waits for an operator', () => {
  expect(decide(facts())).toEqual({ state: 'ready', problems: [], operator_approved: false });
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
  const landed = (head: string) =>
    decide(facts({ landings: [{ result: { outcome: 'ask', head }, asks: answer('land') }] }));
  expect(landed(HEAD).operator_approved).toBe(true);
  expect(landed(OLD).operator_approved).toBe(false);

  const taken = (head: string) =>
    decide(facts({ reviews: [{ result: { outcome: 'ask', head }, asks: answer('take-as-is') }] }));
  expect(taken(HEAD).state).toBe('ready');
  expect(taken(OLD).state).toBe('blocked');
});

test('a pull request someone merged already is merged, whatever else holds', () => {
  expect(decide(facts({ reviews: [], mergeable: 'unknown' }, { state: 'merged' })).state).toBe(
    'merged'
  );
});
