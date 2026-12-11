// @archon-test-isolated
/**
 * A parent blocked on sub-runs takes no answer of its own: each sub-run that asks is its own
 * attention item, answered by its ref, and the parent continues by itself once they finish.
 * Real SQLite; every command runs in this process.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { printedAnswers } from '@archon/workflows/test-utils';
import { route } from '../test-support/cli-route';
import {
  type Fixture,
  makeFixture,
  type RunRow,
  RUNS_SQL,
} from '../test-support/run-ended-fixture';

const track = trackTempRoots();

const ASK_CHILD = `name: ask-child
description: Asks one question.
mutates_checkout: false
nodes:
  - id: ask
    wait:
      attention: "Ship it?"
      form: select
      options: [{id: ship}, {id: hold}]
  - id: done
    depends_on: [ask]
    bash: printf 'answered:%s' "$ask.output.decision"
`;

const ASK_PARENT = `name: ask-parent
description: One sub-run that asks.
mutates_checkout: false
nodes:
  - id: sub
    workflow: ask-child
`;

const GATE_CHILD = `name: gate-child
description: Holds at an approval gate that declares its own decisions.
mutates_checkout: false
nodes:
  - id: review
    approval:
      message: "Ship it?"
      decisions:
        - id: ship
        - id: hold
  - id: done
    depends_on: [review]
    bash: printf 'approved'
`;

const GATE_PARENT = `name: gate-parent
description: One sub-run held at a gate.
mutates_checkout: false
nodes:
  - id: sub
    workflow: gate-child
`;

const ASK_FAN = `name: ask-fan
description: Two sub-runs that ask.
mutates_checkout: false
nodes:
  - id: list
    bash: printf '%s' '["a","b"]'
  - id: fan
    depends_on: [list]
    workflow: ask-child
    fan_out:
      items: "$list.output"
      max_parallel: all
`;

async function fixtureWithWorkflows(label: string): Promise<Fixture> {
  const fixture = await makeFixture(track, label);
  const workflows = join(fixture.projectRoot, '.archon', 'workflows');
  writeFileSync(join(workflows, 'ask-child.yaml'), ASK_CHILD);
  writeFileSync(join(workflows, 'ask-parent.yaml'), ASK_PARENT);
  writeFileSync(join(workflows, 'ask-fan.yaml'), ASK_FAN);
  writeFileSync(join(workflows, 'gate-child.yaml'), GATE_CHILD);
  writeFileSync(join(workflows, 'gate-parent.yaml'), GATE_PARENT);
  return fixture;
}

interface QueueItem {
  kind: string;
  ref: string;
  run?: { id: string };
}

const listed = async (fixture: Fixture): Promise<QueueItem[]> =>
  (
    JSON.parse(
      await fixture.cli(route.attention, ['workflow', 'attention', '--all', '--json'])
    ) as {
      items: QueueItem[];
    }
  ).items;

const runs = (fixture: Fixture): (RunRow & { meta: Record<string, unknown> })[] =>
  fixture
    .rows<RunRow>(RUNS_SQL)
    .map(row => ({ ...row, meta: JSON.parse(row.metadata) as Record<string, unknown> }));

/** The parent paused on a `children` wait for exactly these sub-runs, with no gate. */
function expectBlockedOn(
  fixture: Fixture,
  parentWorkflow: string,
  childWorkflow = 'ask-child'
): string[] {
  const all = runs(fixture);
  const parent = all.find(run => run.workflow_name === parentWorkflow);
  const children = all.filter(run => run.workflow_name === childWorkflow).map(run => run.id);
  expect(parent?.status).toBe('paused');
  expect(parent?.meta.approval).toBeUndefined();
  const wait = parent?.meta.wait as { kind?: string; childRunIds?: string[] } | undefined;
  expect(wait?.kind).toBe('children');
  expect([...(wait?.childRunIds ?? [])].sort()).toEqual([...children].sort());
  return children;
}

async function refOf(fixture: Fixture, childRunId: string): Promise<string> {
  const item = (await listed(fixture)).find(
    entry =>
      (entry.kind === 'attention' || entry.kind === 'awaiting_response') &&
      entry.run?.id === childRunId
  );
  if (item === undefined) throw new Error(`No attention item for sub-run ${childRunId}`);
  return item.ref;
}

/** The answers a sub-run's `ship`/`hold` pause accepts, as `printedAnswers` names them. */
const SHIP_OR_HOLD = ['hold', 'ship'];

/**
 * Every place an operator reads a paused sub-run: the run's output (the parent's block notice
 * and each sub-run's own pause notice), attention's list, the single read of each paused
 * sub-run and of the parent, `workflow get` on each sub-run, and `workflow wait` on the
 * parent. Each answers only by the sub-runs' own refs, with exactly the answers the pause
 * accepts (`printedAnswers`, the owner's test reader), and prints no legacy verb, no answer by
 * run id and no `--occurrence` pin. The parent's read and its wait name one sub-run: the first
 * that needs someone.
 */
async function expectAnsweredByRef(
  fixture: Fixture,
  { output, parent }: { output: string; parent: string },
  children: readonly string[]
): Promise<void> {
  const refs = new Map<string, string>();
  for (const child of children) refs.set(child, await refOf(fixture, child));
  const all = [...refs.values()];
  // A positional answer by a run id, full or abbreviated: each starts with its first 8
  // characters, which is how the CLI shortens one.
  const byRunId = new RegExp(
    `answer (${runs(fixture)
      .map(run => run.id.slice(0, 8))
      .join('|')})`
  );
  const surfaces: [string, string, readonly string[]][] = [
    ['notice', output, all],
    ['list', await fixture.cli(route.attention, ['workflow', 'attention', '--all']), all],
  ];
  for (const [child, ref] of refs)
    surfaces.push(
      ['read', await fixture.cli(route.attention, ['workflow', 'attention', child]), [ref]],
      ['get', await fixture.cli(route.get, ['workflow', 'get', child]), [ref]]
    );
  for (const [surface, text] of [
    ['parent read', await fixture.cli(route.attention, ['workflow', 'attention', parent])],
    ['wait', await fixture.cli(route.wait, ['workflow', 'wait', parent])],
  ] as const) {
    const named = [...new Set(printedAnswers(text).map(({ ref }) => ref))];
    expect({ surface, named: named.length }).toEqual({ surface, named: 1 });
    surfaces.push([surface, text, named.filter(ref => all.includes(ref))]);
  }
  for (const [surface, text, expected] of surfaces) {
    const printed = printedAnswers(text);
    const answered = new Map<string, string[]>();
    for (const { ref, answer } of printed)
      answered.set(ref, [...(answered.get(ref) ?? []), answer]);
    expect({ surface, refs: [...answered.keys()].sort() }).toEqual({
      surface,
      refs: [...expected].sort(),
    });
    for (const [ref, answers] of answered)
      expect({ surface, ref, answers: answers.sort() }).toEqual({
        surface,
        ref,
        answers: SHIP_OR_HOLD,
      });
    expect(text).not.toMatch(/workflow (approve|reject|respond)\b/);
    expect(text).not.toMatch(byRunId);
    expect(text).not.toContain('--occurrence');
  }
}

const parentOf = (fixture: Fixture, workflow: string): string => {
  const parent = runs(fixture).find(run => run.workflow_name === workflow);
  if (parent === undefined) throw new Error(`No ${workflow} run`);
  return parent.id;
};

async function answer(fixture: Fixture, childRunId: string): Promise<void> {
  const ref = await refOf(fixture, childRunId);
  await fixture.cli(route.answer, ['workflow', 'answer', '--ref', ref, '--choose', 'ship']);
}

describe('a parent blocked on sub-runs', () => {
  test('continues by itself once its sub-run is answered by its ref', async () => {
    const fixture = await fixtureWithWorkflows('sub-run');
    const output = await fixture.cli(route.run, ['workflow', 'run', 'ask-parent', '--no-worktree']);
    // Neither the parent's block nor the sub-run's own question names a legacy verb.
    expect(output).not.toMatch(/\b(approve|reject|respond)\b/);
    const [child] = expectBlockedOn(fixture, 'ask-parent');
    if (child === undefined) throw new Error('No sub-run');
    await expectAnsweredByRef(fixture, { output, parent: parentOf(fixture, 'ask-parent') }, [
      child,
    ]);

    await answer(fixture, child);
    await fixture.cli(route.wake, ['workflow', 'wake']);

    expect(runs(fixture).map(run => run.status)).toEqual(['completed', 'completed']);
  });

  test('a fan-out joins once every sub-run is answered by its ref', async () => {
    const fixture = await fixtureWithWorkflows('fan-out');
    const output = await fixture.cli(route.run, ['workflow', 'run', 'ask-fan', '--no-worktree']);
    expect(output).not.toMatch(/\b(approve|reject|respond)\b/);
    const [first, second] = expectBlockedOn(fixture, 'ask-fan');
    if (first === undefined || second === undefined) throw new Error('Expected two sub-runs');
    await expectAnsweredByRef(fixture, { output, parent: parentOf(fixture, 'ask-fan') }, [
      first,
      second,
    ]);

    await answer(fixture, first);
    await fixture.cli(route.wake, ['workflow', 'wake']);
    // One finished sub-run does not release a parent still waiting on the other.
    expect(runs(fixture).find(run => run.workflow_name === 'ask-fan')?.status).toBe('paused');
    expect(runs(fixture).find(run => run.id === second)?.status).toBe('paused');

    await answer(fixture, second);
    await fixture.cli(route.wake, ['workflow', 'wake']);
    expect(runs(fixture).map(run => run.status)).toEqual(['completed', 'completed', 'completed']);
  });

  test('a fan-out parent read from outside its project names a lookup that finds its sub-runs', async () => {
    const fixture = await fixtureWithWorkflows('fan-out-elsewhere');
    await fixture.cli(route.run, ['workflow', 'run', 'ask-fan', '--no-worktree']);
    const [first, second] = expectBlockedOn(fixture, 'ask-fan');
    if (first === undefined || second === undefined) throw new Error('Expected two sub-runs');
    // A directory that is no project: `get` reads a run by its full id from anywhere.
    const elsewhere = join(dirname(fixture.projectRoot), 'elsewhere');
    mkdirSync(elsewhere);
    const text = await fixture.cli(route.get, [
      'workflow',
      'get',
      parentOf(fixture, 'ask-fan'),
      '--cwd',
      elsewhere,
    ]);
    // Follow the lookup the block names for a caller outside the project.
    const lookup = /`archon workflow (attention --all)`/.exec(text)?.[1];
    expect(lookup).toBe('attention --all');
    const listed = await fixture.cli(route.attention, [
      'workflow',
      ...(lookup ?? '').split(' '),
      '--cwd',
      elsewhere,
    ]);
    const refs = new Set(printedAnswers(listed).map(({ ref }) => ref));
    expect([...refs].sort()).toEqual(
      [await refOf(fixture, first), await refOf(fixture, second)].sort()
    );
  });

  test('a sub-run held at an approval gate is answered by its ref with only its own decisions', async () => {
    const fixture = await fixtureWithWorkflows('sub-run-gate');
    const output = await fixture.cli(route.run, [
      'workflow',
      'run',
      'gate-parent',
      '--no-worktree',
    ]);
    const [child] = expectBlockedOn(fixture, 'gate-parent', 'gate-child');
    if (child === undefined) throw new Error('No sub-run');
    const ref = await refOf(fixture, child);
    // Every surface offers exactly the gate's declared decisions, never approve or reject.
    await expectAnsweredByRef(fixture, { output, parent: parentOf(fixture, 'gate-parent') }, [
      child,
    ]);

    await fixture.cli(route.answer, ['workflow', 'answer', '--ref', ref, '--choose', 'ship']);
    await fixture.cli(route.wake, ['workflow', 'wake']);
    expect(runs(fixture).map(run => run.status)).toEqual(['completed', 'completed']);
  });
});
