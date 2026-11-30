import { expect, test } from 'bun:test';
import { summarizeChecks, type CheckObservation, type ForgeResponse } from './operations';
import { runForgeReadConformance, type ForgeReadConformanceCase } from './outbound-conformance';

const ref = { repo: { host: 'forge.example', path: 'owner/repo' }, number: 1 };
const check: CheckObservation = {
  unit: { kind: 'check', id: '42', name: 'build' },
  nativeState: 'completed',
  phase: 'completed',
  nativeResult: 'success',
  result: 'success',
  state: 'green',
  rerun: { id: 'build-run', attempt: 2 },
};
const fixture: ForgeReadConformanceCase = {
  name: 'build',
  request: { operationId: 'observe', op: 'checks.state', ref },
  expected: {
    revision: 'head',
    state: 'green',
    approvalPending: false,
    units: [{ ...check.unit, rerun: check.rerun }],
  },
};

function observation(units: CheckObservation[], revision = 'head'): ForgeResponse {
  return {
    operationId: 'observe',
    ok: true,
    result: {
      op: 'checks.state',
      value: {
        ref,
        revision,
        units,
        summary: summarizeChecks(units),
        required: null,
        approvalPending: false,
      },
    },
  };
}

test('read conformance accepts matching unit identity and rerun attempt', async () => {
  expect(await runForgeReadConformance(async () => observation([check]), [fixture])).toEqual([]);
});

test('read conformance accepts an observation at the revision the request names', async () => {
  const requested: ForgeReadConformanceCase = {
    ...fixture,
    request: { ...fixture.request, revision: 'pinned' },
    expected: { ...fixture.expected, revision: 'pinned' },
  };
  expect(
    await runForgeReadConformance(async () => observation([check], 'pinned'), [requested])
  ).toEqual([]);
});

test('read conformance rejects an observation for another revision than the request names', async () => {
  const requested: ForgeReadConformanceCase = {
    ...fixture,
    request: { ...fixture.request, revision: 'pinned' },
    expected: { ...fixture.expected, revision: 'pinned' },
  };
  expect(
    await runForgeReadConformance(async () => observation([check], 'head'), [requested])
  ).toEqual(['build: correlation, target, revision or state differs']);
});

test('read conformance keeps every unit failure in fixture order', async () => {
  const missing = { ...check.unit, id: 'missing', rerun: null };
  expect(
    await runForgeReadConformance(
      async () => observation([{ ...check, rerun: null }]),
      [
        {
          ...fixture,
          expected: { ...fixture.expected, units: [...fixture.expected.units, missing] },
        },
      ]
    )
  ).toEqual([
    'build: rerun identity or attempt differs',
    'build: rerun identity or attempt differs',
    'build: enumerated unit identities differ',
  ]);
});
