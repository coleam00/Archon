// Run with `bun test ./.archon/workflows/sdlc-reference`. It needs no Archon, forge or model.
import { expect, test } from 'bun:test';
import { type Checks, decide, type Facts, next } from '../.shared/gate.ts';

const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);

type Unit = Checks['units'][number];
const unit = (result: Unit['result'], state: Unit['state'], id = '1'): Unit => ({
  unit: { kind: 'check', id, name: 'unit' },
  nativeState: 'completed',
  phase: 'completed',
  nativeResult: result,
  result,
  state,
});
const green = unit('success', 'green');
const red = unit('failure', 'red');
const pending = unit(null, 'pending', '2');

function checks(units: Unit[], more: Partial<Checks> = {}): { by: 'checks'; checks: Checks } {
  return { by: 'checks', checks: { units, required: requires([]), runsPending: false, ...more } };
}
function requires(units: Unit[]): NonNullable<Checks['required']> {
  const counts = { total: units.length, green: 0, red: 0, pending: 0, gated: 0, unknown: 0 };
  return { units, summary: { state: units[0]?.state ?? 'none', counts } };
}

/** A reviewed, green pull request nobody has approved for landing yet. */
const facts = (change: Partial<Facts> = {}, pr: Partial<Facts['pr']> = {}): Facts => ({
  pr: { state: 'open', base: 'main', is_draft: false, head: HEAD, ...pr },
  baseBranch: 'main',
  mergeable: 'clean',
  proof: checks([green]),
  reviews: [{ result: { outcome: 'approve', head: HEAD }, asks: [] }],
  landings: [],
  ...change,
});
const answer = (option: string) => [{ answer: { option } }];
/** A land run that asked about these problems, and what an operator answered. */
const asked = (problems: string[], option = 'land', head = HEAD): Facts['landings'][number] => ({
  result: { outcome: 'ask', head, problems },
  asks: answer(option),
});
const blockedBy = (given: Facts): string[] => {
  const { state, problems } = decide(given);
  expect(state).toBe('blocked');
  return problems;
};

test('a reviewed, green, clean pull request is ready, and says whether an operator approved', () => {
  const ready = { state: 'ready' as const, problems: [], accepted: [] };
  expect(decide(facts())).toEqual({ ...ready, operator_approved: false });
  expect(decide(facts({ landings: [asked([])] }))).toEqual({ ...ready, operator_approved: true });
});

test('a review counts for the last round and its own commit only', () => {
  const round = (outcome: 'approve' | 'return', head: string) => ({
    result: { outcome, head },
    asks: [],
  });
  blockedBy(facts({ reviews: [round('approve', OLD)] }));
  blockedBy(facts({ reviews: [round('approve', HEAD), round('return', HEAD)] }));

  const taken = (option: string, head: string): Facts =>
    facts({ reviews: [{ result: { outcome: 'ask', head }, asks: answer(option) }] });
  expect(decide(taken('take-as-is', HEAD)).state).toBe('ready');
  blockedBy(taken('take-as-is', OLD));
  blockedBy(taken('stop', HEAD));
});

test('a draft leaves draft before its checks count, once nothing else is wrong', () => {
  for (const proof of [checks([]), checks([red]), checks([green], { required: null })])
    expect(decide(facts({ proof }, { is_draft: true })).state).toBe('draft');
  blockedBy(facts({ mergeable: 'conflict' }, { is_draft: true }));
});

test.each<[string, Facts['proof']]>([
  ['a check that runs', checks([green, pending])],
  ['a required check that has not reported', checks([green], { required: requires([pending]) })],
  ['a CI run that has reported no check yet', checks([], { runsPending: true })],
])('waits for %s', (_, proof) => {
  expect(decide(facts({ proof })).state).toBe('waiting');
});

test.each<[string, Facts['proof']]>([
  ['a failed check', checks([red])],
  // The forge sets `approvalPending` for this too, but no CI run waits.
  [
    'a check of another app that asks for an action',
    checks([green, unit('action_required', 'gated', '2')], { approvalPending: true }),
  ],
  ['a check in a state nobody knows', checks([green, unit('unknown', 'unknown', '2')])],
  ['no checks', checks([])],
  ['skipped checks only', checks([unit('skipped', 'green')])],
  ['unknown required checks', checks([green], { required: null })],
  [
    'a pending approval while the open runs are unknown',
    checks([green], { approvalPending: true, runsPending: null }),
  ],
  ['a failed project command', { by: 'command', passed: false, head: HEAD }],
  ['a project command that ran on another commit', { by: 'command', passed: true, head: OLD }],
])('`land` settles %s, at the commit it was asked about', (_, proof) => {
  const problems = blockedBy(facts({ proof }));
  expect(problems).toHaveLength(1);
  expect(decide(facts({ proof, landings: [asked(problems)] }))).toEqual({
    state: 'ready',
    problems: [],
    operator_approved: true,
    accepted: problems,
  });
  blockedBy(facts({ proof, landings: [asked(problems, 'land', OLD)] }));
});

// `land` never leads to a wait that no event ends: these stay blocked until someone acts.
test.each<[string, Partial<Facts>, Partial<Facts['pr']>]>([
  ['a closed pull request', {}, { state: 'closed' }],
  ['a wrong base branch', {}, { base: 'release' }],
  ['a conflict', { mergeable: 'conflict' }, {}],
  ['an unreviewed head', { reviews: [] }, {}],
  [
    'a CI run waiting for approval',
    { proof: checks([], { approvalPending: true, runsPending: true }) },
    {},
  ],
  [
    'running checks while the required ones are unknown',
    { proof: checks([green, pending], { required: null }) },
    {},
  ],
  [
    'running checks while the open runs are unknown',
    { proof: checks([green, pending], { runsPending: null }) },
    {},
  ],
])('`land` never settles %s', (_, change, pr) => {
  const [problem, ...unproved] = blockedBy(facts(change, pr));
  const landings = [asked([problem as string, ...unproved])];
  expect(decide(facts({ ...change, landings }, pr))).toMatchObject({
    state: 'blocked',
    problems: [problem],
  });
});

test('`land` settles nothing the ask did not name', () => {
  const problems = blockedBy(facts({ proof: checks([red]) }));
  const again = (units: Unit[], landings = [asked(problems)]): string =>
    decide(facts({ proof: checks(units), landings })).state;
  expect(again([red])).toBe('ready');
  // The same name, another check: it failed after the operator answered.
  expect(again([red, unit('failure', 'red', '3')])).toBe('blocked');
  // Accepted, but another check still runs.
  expect(again([red, pending])).toBe('waiting');
  // A run that asked nothing keeps the answer, a later ask replaces it.
  const waited: Facts['landings'][number] = {
    result: { outcome: 'waiting', head: HEAD, problems },
    asks: [],
  };
  expect(again([red], [asked(problems), waited])).toBe('ready');
  expect(again([red], [asked(problems), asked(problems, 'stop')])).toBe('blocked');
});

test('`land` holds when the forge fails to name the required checks for another reason', () => {
  const unknown = (requiredUnknownReason: string) =>
    checks([green], { required: null, requiredUnknownReason });
  const problems = blockedBy(facts({ proof: unknown('HTTP 502') }));
  const again = facts({ proof: unknown('no answer in time'), landings: [asked(problems)] });
  expect(decide(again).state).toBe('ready');
});

test('only `land`, to every ask of the run, is an approval', () => {
  const problems = blockedBy(facts({ proof: checks([red]) }));
  for (const options of [['stop'], ['send-back'], ['land', 'stop']]) {
    const landing = { ...asked(problems), asks: options.flatMap(answer) };
    const decision = decide(facts({ proof: checks([red]), landings: [landing] }));
    expect(decision).toMatchObject({ state: 'blocked', operator_approved: false });
  }
});

test('a pull request someone merged already is merged, whatever else holds', () => {
  const merged = facts({ reviews: [], mergeable: 'unknown' }, { state: 'merged' });
  expect(decide(merged).state).toBe('merged');
});

test('whatever the judge says, only a ready change merges', () => {
  expect(next('ready', 'merge')).toBe('merge');
  expect(next('blocked', 'merge')).toBe('refuse');
  expect(next('waiting', 'merge')).toBe('waiting');
  expect(next('merged', 'merge')).toBe('merged');
  expect(next('ready', null)).toBe('refuse');
  expect(next('ready', 'ask')).toBe('ask');
  expect(next('blocked', 'return')).toBe('return');
});
