import { expect, test } from 'bun:test';
import {
  summarizeChecks,
  type CheckObservation,
  type ForgeResponse,
  type PluginMetadata,
} from './operations';
import {
  runForgeMutationConformance,
  runForgeOverviewConformance,
  runForgePrHeadConformance,
  runForgeReadConformance,
  type ForgeOverviewConformanceCase,
  type ForgePrHeadConformanceCase,
  type ForgeReadConformanceCase,
} from './outbound-conformance';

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

const repo = ref.repo;
const overviewMetadata = {
  protocol: 1,
  name: 'test',
  version: '1',
  forge: 'test',
  hosts: [repo.host],
  capabilities: ['repo.overview'],
  token_env: [],
} satisfies PluginMetadata;
const overviewCase: ForgeOverviewConformanceCase = {
  name: 'overview',
  request: { operationId: 'overview', op: 'repo.overview', repo, since: '2026-11-20T00:00:00Z' },
  expected: {
    counts: { issues_open: 2, prs_open: 0 },
    absent: ['prs_draft'],
    pullRequests: undefined,
    issues: [7, 4],
  },
};
const listUrl = 'https://forge.example/owner/repo/issues';
const listed = (number: number) => ({
  ref: { repo, number },
  kind: 'issue' as const,
  url: `${listUrl}/${String(number)}`,
  state: 'open' as const,
  title: `Issue ${String(number)}`,
  updatedAt: '2026-11-21T00:00:00Z',
});
function overview(value: object): ForgeResponse {
  return {
    operationId: 'overview',
    ok: true,
    result: {
      op: 'repo.overview',
      value: {
        repo,
        since: overviewCase.request.since,
        url: 'https://forge.example/owner/repo',
        name: 'owner/repo',
        stats: {
          issues_open: { count: 2, url: listUrl },
          prs_open: { count: 0, url: listUrl },
        },
        issues: [listed(7), listed(4)],
        ...value,
      },
    },
  };
}
const overviewFailures = (value: object) =>
  runForgeOverviewConformance(async () => overview(value), overviewMetadata, [overviewCase]);

test('overview conformance accepts the counts, absences and lists the fixture set up', async () => {
  expect(await overviewFailures({})).toEqual([]);
});

test('overview conformance reports a wrong count, an invented stat and a missing item', async () => {
  expect(
    await overviewFailures({
      stats: {
        issues_open: { count: 3, url: listUrl },
        prs_draft: { count: 0, url: listUrl },
      },
      issues: [listed(7)],
    })
  ).toEqual([
    'overview: issues_open expected 2, received 3',
    'overview: prs_open expected 0, received undefined',
    'overview: prs_draft is reported but the fixture has no such fact',
    'overview: listed issues differ',
  ]);
  expect(await overviewFailures({ repo: { ...repo, path: 'other/repo' } })).toEqual([
    'overview: no valid overview of the requested repository',
  ]);
});

const headSha = 'a'.repeat(40);
const headCase: ForgePrHeadConformanceCase = {
  name: 'fork head',
  request: { operationId: 'head', op: 'pr.head', ref },
  expected: { revision: headSha, ref: 'refs/pull/1/head' },
};
const headFailures = (value: object) =>
  runForgePrHeadConformance(
    async () =>
      ({ operationId: 'head', ok: true, result: { op: 'pr.head', value } }) as ForgeResponse,
    overviewMetadata,
    [headCase]
  );

test('pr.head conformance accepts the head commit and ref the fixture set up', async () => {
  expect(await headFailures({ pr: ref, revision: headSha, ref: 'refs/pull/1/head' })).toEqual([]);
});

test('pr.head conformance reports another head, another pull request and a malformed ref', async () => {
  expect(
    await headFailures({ pr: ref, revision: 'b'.repeat(40), ref: 'refs/pull/1/head' })
  ).toEqual(['fork head: head revision or ref differs']);
  expect(
    await headFailures({ pr: { ...ref, number: 2 }, revision: headSha, ref: 'refs/pull/2/head' })
  ).toEqual(['fork head: no valid head of the requested pull request']);
  expect(await headFailures({ pr: ref, revision: headSha, ref: 'pull/1/head' })).toEqual([
    'fork head: no valid head of the requested pull request',
  ]);
});

test('mutation conformance accepts a merge refused as rate-limited, with and without retryAt', async () => {
  const merge = {
    operationId: 'merge',
    op: 'pr.merge',
    ref,
    method: 'squash',
    conditions: { head: 'head' },
  } as const;
  const refusal = (retryAt?: string): ForgeResponse => ({
    operationId: 'merge',
    ok: false,
    error: { kind: 'rate_limited', message: 'limited', ...(retryAt ? { retryAt } : {}) },
    mutation: {
      op: 'pr.merge',
      target: ref,
      outcome: 'refused',
      merge: { method: 'squash', conditions: { head: 'head' } },
    },
  });
  const metadata = {
    ...overviewMetadata,
    capabilities: ['pr.merge'],
    mutationConditions: { 'pr.merge': ['head'] },
  } satisfies PluginMetadata;
  const conformance = (answer: ForgeResponse, retryAt: string | undefined) =>
    runForgeMutationConformance(async () => answer, metadata, [
      {
        name: 'rate limited',
        request: merge,
        expectedOutcome: 'refused',
        expectedError: { kind: 'rate_limited', retryAt },
      },
    ]);
  const resetAt = '2026-12-08T13:00:00Z';
  // The reset survives validation; an older plugin that sends none stays conformant.
  expect(await conformance(refusal(resetAt), resetAt)).toEqual([]);
  expect(await conformance(refusal(), undefined)).toEqual([]);
  // A boundary that drops the reset the fixture set up is reported.
  expect(await conformance(refusal(), resetAt)).toEqual([
    `rate limited: expected error rate_limited until ${resetAt}, received rate_limited until undefined`,
  ]);
});
