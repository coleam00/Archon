/**
 * What `runStart` turns its input into before the drain sees it: the isolation its checkout
 * inputs ask for, the combinations it refuses, and the receipt it writes as a binary that
 * predates it reads that receipt. Which starts are admitted is the operation's conformance
 * (`run-start.conformance.ts`).
 */
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { runModelOverridesSchema } from '@archon/workflows/schemas/model-binding';
import { startCause } from '@archon/workflows/schemas/resource-start';
import { shippedIntentSchema } from '../db/shipped-intent.test-fixture';
import { storableIntent } from '../db/start-receipt-writes';
import { operatorStart } from '../workflows/operator-start';
import { runStartInputSchema, startIsolation, takenOver } from './run-start-operation';

describe('startIsolation', () => {
  test('maps each checkout input to the isolation the drain reconciles', () => {
    expect(startIsolation({})).toEqual({ kind: 'default' });
    expect(startIsolation({ noWorktree: true })).toEqual({ kind: 'in-place' });
    expect(startIsolation({ branch: 'fix', from: 'abc', base: 'dev' })).toEqual({
      kind: 'worktree',
      branch: 'fix',
      fromBranch: 'abc',
      baseOverride: 'dev',
    });
    expect(startIsolation({ base: 'dev' })).toEqual({ kind: 'worktree', baseOverride: 'dev' });
  });
});

const dispatched = { base_branch: 'dev', inputs_resolved: true };
// The last three rows are from before a start recorded the names it was given.
test.each([
  ['those its preparation recorded', { given_inputs: ['issue'] }, { issue: 7 }],
  [
    'those its preparation recorded, whatever its dispatch lists',
    { given_inputs: [], dispatch: { ...dispatched, supplied_inputs: ['strict'] } },
    {},
  ],
  [
    'those its dispatch lists',
    { dispatch: { ...dispatched, supplied_inputs: ['issue'] } },
    { issue: 7 },
  ],
  ['none when a dispatched run lists none', { dispatch: dispatched }, {}],
  ['all when the run was never dispatched', {}, { issue: 7, strict: false }],
])('the inputs a superseding start takes over: %s', (_case, recorded, expected) => {
  const inputs = {
    inputs: { issue: '7', strict: 'false' },
    inputs_values: { issue: 7, strict: false },
  };
  const run = { id: 'run-1', user_message: 'go', metadata: { ...inputs, ...recorded } };
  expect(takenOver(run, {})).toEqual({ takenOverInputs: expected });
});

describe('the runStart input', () => {
  const start = { workflow: 'build', project: 'p' };
  const refusal = (input: object) => {
    const parsed = runStartInputSchema.safeParse(input);
    return parsed.success ? undefined : parsed.error.issues.map(issue => issue.message).join('; ');
  };

  test('refuses checkout and continuation choices that cannot go together', () => {
    expect(refusal({ ...start, branch: 'b', noWorktree: true })).toContain('noWorktree');
    expect(refusal({ ...start, base: 'dev', noWorktree: true })).toContain('base');
    expect(refusal({ ...start, adopt: 'a', supersedes: 'b' })).toContain('not both');
    expect(refusal({ ...start, adopt: 'a', branch: 'b' })).toContain('adopt');
    expect(refusal({ ...start, config: {}, configFromRun: 'r' })).toContain('not both');
    expect(refusal({ ...start, from: 'abc', container: true })).toContain('container run');
    expect(refusal({ ...start, adopt: 'a', container: false })).toContain('adopt');
    expect(refusal({ ...start, noWorktree: true, container: true })).toBeUndefined();
  });

  test('refuses a pull request beside any other checkout choice', () => {
    const pullRequest = { repo: { host: 'github.com', path: 'acme/app' }, number: 7 };
    for (const choice of [
      { branch: 'b' },
      { from: 'abc' },
      { noWorktree: true },
      { container: false },
      { adopt: 'a' },
    ])
      expect(refusal({ ...start, pullRequest, ...choice })).toContain('pullRequest');
    expect(refusal({ ...start, pullRequest })).toBeUndefined();
    expect(refusal({ ...start, pullRequest: { ...pullRequest, number: 0 } })).toBeDefined();
  });

  test("refuses a config layer and a model binding by their parsers' rules", () => {
    expect(refusal({ ...start, config: { configPath: '/etc/x' } })).toBeDefined();
    expect(refusal({ ...start, model: { large: '' } })).toBeDefined();
    expect(refusal({ ...start, config: { docs: { path: 'd' } }, model: { large: 'x/y' } })).toBe(
      undefined
    );
  });
});

/**
 * `startOverridesSchema` as 0.19.0 shipped it: what an older binary parses a stored
 * `start_overrides` with. Frozen here on purpose; it must not follow the live schema.
 */
const startOverridesAt019 = z.object({
  config: z.object({ path: z.string().min(1) }).optional(),
  models: runModelOverridesSchema.optional(),
});

/** An operator start with every choice set, adopting a run's checkout on an item. */
const written = operatorStart({
  startId: crypto.randomUUID(),
  hostId: 'host-1',
  runAsUserId: 'user-1',
  cwd: '/repo',
  discoveryCwd: '/draft',
  workflowName: 'build',
  inputs: { note: 'x' },
  isolation: { kind: 'worktree', branch: 'archon/task-1' },
  itemKey: 'issue-1',
  checkoutFrom: { runId: 'run-0', branch: 'archon/task-1', commit: 'a'.repeat(40) },
  checkoutPr: undefined,
  startOverrides: {
    message: 'go',
    continuation: { runId: 'run-0', mode: 'adopt' },
    configLayer: { docs: { path: 'd' } },
    configFromRun: { runId: 'run-9' },
    models: { tiers: { large: 'claude/opus' } },
    conversation: 'caller-1',
  },
});

describe('an operator start read by a binary that predates it', () => {
  test('its intent column parses under the shipped intent schema, its branch named for it', () => {
    const [binding] = written.bindings;
    if (binding === undefined) throw new Error('The start wrote no binding');
    const [intent] = storableIntent(binding);
    const parsed = shippedIntentSchema
      .extend({ capacity: shippedIntentSchema.shape.capacity.optional() })
      .parse(JSON.parse(intent));
    expect(parsed).not.toHaveProperty('startOverrides');
    expect(parsed.launch.isolation).toEqual({ kind: 'worktree', branch: 'archon/task-1' });
  });

  test('its start_overrides parse under 0.19.0, which keeps the models and drops the rest', () => {
    const stored = JSON.parse(JSON.stringify(written.bindings[0]?.startOverrides));
    expect(startOverridesAt019.parse(stored)).toEqual({
      models: { tiers: { large: 'claude/opus' } },
    });
  });
});

test("a start's pull request is stored in its own column, as a pr-head binding's is", () => {
  const pr = { repo: { host: 'github.com', path: 'acme/app' }, number: 7 };
  const { bindings } = operatorStart({
    startId: crypto.randomUUID(),
    hostId: 'host-1',
    runAsUserId: 'user-1',
    cwd: '/repo',
    discoveryCwd: undefined,
    workflowName: 'build',
    inputs: {},
    isolation: { kind: 'default' },
    itemKey: undefined,
    checkoutFrom: undefined,
    checkoutPr: pr,
    startOverrides: { message: '' },
  });
  const [binding] = bindings;
  if (binding === undefined) throw new Error('The start wrote no binding');
  const [intent, , , checkoutPr] = storableIntent(binding);
  expect(JSON.parse(intent)).not.toHaveProperty('checkoutPr');
  expect(JSON.parse(checkoutPr ?? 'null')).toEqual(pr);
});

test('the run list reads an operator start receipt as an operator start', () => {
  expect(startCause(written.receipt)).toEqual({ kind: 'operator_start' });
});
