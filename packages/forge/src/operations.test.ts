import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import {
  checksObservationSchema,
  forgeRequestSchema,
  pluginMetadataSchema,
  summarizeChecks,
  type CheckObservation,
} from './operations';

test('pr.push requires a checkout and pinned commit object IDs', () => {
  const request = {
    operationId: 'push',
    op: 'pr.push',
    ref: { repo: { host: 'forge.example', path: 'team/repo' }, number: 7 },
    checkout: resolve('checkout'),
    commit: 'a'.repeat(40),
    expectedHead: 'b'.repeat(40),
  };
  expect(forgeRequestSchema.safeParse(request).success).toBe(true);
  expect(
    forgeRequestSchema.safeParse({
      ...request,
      commit: 'a'.repeat(64),
      expectedHead: 'b'.repeat(64),
    }).success
  ).toBe(true);
  for (const field of ['ref', 'checkout', 'commit', 'expectedHead']) {
    const missing = Object.fromEntries(Object.entries(request).filter(([key]) => key !== field));
    expect(forgeRequestSchema.safeParse(missing).success).toBe(false);
  }
  expect(forgeRequestSchema.safeParse({ ...request, checkout: 'relative/checkout' }).success).toBe(
    false
  );
  for (const field of ['commit', 'expectedHead'])
    for (const value of ['HEAD', 'abc123', '-f', 'a'.repeat(39), 'g'.repeat(40)])
      expect(forgeRequestSchema.safeParse({ ...request, [field]: value }).success).toBe(false);
});

const failed: CheckObservation = {
  unit: { kind: 'commit_status', id: '42', name: 'external-ci' },
  nativeState: 'failure',
  phase: 'completed',
  nativeResult: 'failure',
  result: 'failure',
  state: 'red',
};
test('cannot certify green or none when enumerated external statuses are red', () => {
  const observation = {
    ref: { repo: { host: 'forge.example', path: 'a/b/c' }, number: 1 },
    revision: 'opaque-object-id',
    units: [failed],
    required: null,
    summary: summarizeChecks([failed]),
  };
  expect(checksObservationSchema.parse(observation).summary.state).toBe('red');
  expect(
    checksObservationSchema.safeParse({ ...observation, summary: summarizeChecks([]) }).success
  ).toBe(false);
});

test('preserves unit kind/id and revision across wire serialization', () => {
  const observation = {
    ref: { repo: { host: 'forge.example', path: 'a/b/c' }, number: 1 },
    revision: 'a'.repeat(64),
    units: [failed],
    required: null,
    summary: summarizeChecks([failed]),
  };
  expect(checksObservationSchema.parse(JSON.parse(JSON.stringify(observation)))).toEqual(
    observation
  );
});

test('new check observations round trip attempts and independent approval evidence', () => {
  const unit = { ...failed, rerun: { id: 'opaque-group', attempt: 4 } };
  const observation = {
    ref: { repo: { host: 'forge', path: 'nested/group/repo' }, number: 1 },
    revision: 'opaque-full-id',
    units: [unit],
    summary: summarizeChecks([unit]),
    required: null,
    approvalPending: true,
  };
  expect(checksObservationSchema.parse(JSON.parse(JSON.stringify(observation)))).toEqual(
    observation
  );
  expect(
    checksObservationSchema.parse({ ...observation, units: [], summary: summarizeChecks([]) })
      .approvalPending
  ).toBe(true);
});

test('merge conditions cannot disappear during validation and reruns cannot duplicate units', async () => {
  const { forgeRequestSchema } = await import('./operations');
  const ref = { repo: { host: 'forge', path: 'repo' }, number: 1 };
  expect(
    forgeRequestSchema.safeParse({
      operationId: '1',
      op: 'pr.merge',
      ref,
      method: 'merge',
      conditions: { head: 'head', extra: 'unsafe' },
    }).success
  ).toBe(false);
  // A merge not pinned to a head is refused before it reaches a plugin.
  expect(
    forgeRequestSchema.safeParse({
      operationId: '1',
      op: 'pr.merge',
      ref,
      method: 'merge',
      conditions: { base: 'base' },
    }).success
  ).toBe(false);
  const selected = { unit: failed.unit, rerun: null };
  for (const units of [[], [selected, selected]])
    expect(
      forgeRequestSchema.safeParse({
        operationId: '2',
        op: 'checks.rerun',
        ref,
        revision: 'head',
        units,
      }).success
    ).toBe(false);
});

test('checks.rerun takes a check entry exactly as checks.state returned it', async () => {
  const { forgeRequestSchema } = await import('./operations');
  const entry: CheckObservation = {
    ...failed,
    unit: { kind: 'check', id: '7', name: 'e2e' },
    rerun: { id: 'run', attempt: 1 },
  };
  const request = forgeRequestSchema.parse({
    operationId: '3',
    op: 'checks.rerun',
    ref: { repo: { host: 'forge', path: 'repo' }, number: 1 },
    revision: 'head',
    units: [entry],
  });
  // Only what identifies the check and its rerun group reaches the plugin.
  expect(request).toMatchObject({ units: [{ unit: entry.unit, rerun: entry.rerun }] });
  expect(Object.keys((request as { units: object[] }).units[0]!)).toEqual(['unit', 'rerun']);
});

test('failure evidence cannot belong to another operation or call observed reruns a refusal', async () => {
  const { mutationFailureSchema } = await import('./operations');
  const target = { repo: { host: 'forge', path: 'repo' }, number: 1 };
  expect(
    mutationFailureSchema.safeParse({
      op: 'pr.ready',
      target,
      outcome: 'outcome_unknown',
      merge: { method: 'merge', conditions: { head: 'head' } },
    }).success
  ).toBe(false);
  const unit = { unit: failed.unit, rerun: { id: 'run', attempt: 1 } };
  expect(
    mutationFailureSchema.safeParse({
      op: 'checks.rerun',
      target,
      outcome: 'refused',
      rerun: {
        revision: 'head',
        requested: [unit],
        observed: [{ ...unit, rerun: { id: 'run', attempt: 2 } }],
      },
    }).success
  ).toBe(false);
});

test('plugin metadata may state how the forge is displayed, with a base64 icon', () => {
  const metadata = {
    protocol: 1,
    name: 'test',
    version: '1',
    forge: 'test',
    hosts: ['forge.example'],
    capabilities: [],
  };
  expect(pluginMetadataSchema.parse(metadata).display).toBeUndefined();
  const icon = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64');
  expect(
    pluginMetadataSchema.parse({ ...metadata, display: { name: 'Test Forge', icon } }).display
  ).toEqual({ name: 'Test Forge', icon });
  for (const refused of ['<svg/>', 'A'.repeat(16 * 1024 + 4)])
    expect(
      pluginMetadataSchema.safeParse({
        ...metadata,
        display: { name: 'Test Forge', icon: refused },
      }).success
    ).toBe(false);
});
