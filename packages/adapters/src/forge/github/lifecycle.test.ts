import { describe, expect, test } from 'bun:test';
import {
  runForgeMutationConformance,
  type ForgeMutationConformanceCase,
} from '@archon/forge/conformance';
import {
  contentDigest,
  forgeResponseSchema,
  type ForgeMutationRequest,
} from '@archon/forge/operations';
import { githubPluginMetadata, handleGithubOperation } from './operations';
import {
  json,
  pull,
  fakeGitHub,
  MERGED_AT,
  mergeGitHub,
  rerunGitHub,
  run,
} from './lifecycle-fixture';
import { prRecord } from './pull-requests';

const repo = { host: 'github.com', path: 'archon/test' };
const ref = { repo, number: 7 };

test('pull request head repositories retain the authorizing HTTPS host claim', () => {
  const hostClaim = true;
  const record = prRecord({ host: 'ghes.example.test:443', path: repo.path, hostClaim }, pull());
  expect(record.head_repo).toEqual({ host: 'ghes.example.test:443', path: repo.path, hostClaim });
});

const marker = '<!-- archon-review-report -->';
const report = `${marker}\nRound 1`;

describe('GitHub lifecycle reads', () => {
  test('reads a work item and distinguishes a pull request from an issue', async () => {
    const response = await run(
      { operationId: 'view-item', op: 'workitem.view', ref },
      fakeGitHub()
    );
    expect(response).toMatchObject({
      ok: true,
      result: { op: 'workitem.view', value: { ref, kind: 'issue', title: 'Issue title' } },
    });
  });

  test('reads a pull request by number and by qualified open head', async () => {
    const byNumber = await run(
      { operationId: 'by-number', op: 'pr.view', selector: { kind: 'number', ref } },
      fakeGitHub()
    );
    expect(byNumber).toMatchObject({
      ok: true,
      result: {
        op: 'pr.view',
        value: { pr: { number: 7, head: 'feature', base: 'dev', state: 'open' }, title: 'A title' },
      },
    });

    const github = fakeGitHub();
    const byHead = await run(
      {
        operationId: 'by-head',
        op: 'pr.view',
        selector: { kind: 'head', repo, headRepo: repo, head: 'feature' },
      },
      github
    );
    expect(byHead).toMatchObject({
      ok: true,
      result: { op: 'pr.view', value: { pr: { number: 7 } } },
    });
    // A closed pull request on the same branch must not answer for the head, so
    // the query never widens past GitHub's default open state.
    expect(github.calls.some(call => call.url.includes('state=all'))).toBe(false);
  });

  test('a pull request view returns its author, and a response without one reports none', async () => {
    const view = {
      operationId: 'author',
      op: 'pr.view',
      selector: { kind: 'number', ref },
    } as const;
    expect(
      await run(view, fakeGitHub({ pull: pull({ user: { id: 42, login: 'octo' } }) }))
    ).toMatchObject({
      ok: true,
      result: { value: { author: { host: 'github.com', id: '42', login: 'octo' } } },
    });
    expect(await run(view, fakeGitHub({ pull: pull({ user: null }) }))).toMatchObject({
      ok: true,
      result: { value: { author: null } },
    });
    const legacy = await run(view, fakeGitHub());
    expect(legacy.ok && legacy.result.value).not.toHaveProperty('author');
  });

  test.each([
    ['open', pull(), { merged_at: null, closed_at: null }],
    [
      'merged',
      pull({
        state: 'closed',
        merged: true,
        merged_at: '2026-11-03T10:00:00Z',
        closed_at: '2026-11-03T10:00:00Z',
      }),
      { merged_at: '2026-11-03T10:00:00Z', closed_at: '2026-11-03T10:00:00Z' },
    ],
    [
      'closed',
      pull({ state: 'closed', merged: false, closed_at: '2026-11-04T10:00:00Z' }),
      { merged_at: null, closed_at: '2026-11-04T10:00:00Z' },
    ],
  ] as const)('a %s pull request view carries its timestamps', async (state, observed, times) => {
    const response = forgeResponseSchema.parse(
      await run(
        { operationId: 'times', op: 'pr.view', selector: { kind: 'number', ref } },
        fakeGitHub({ pull: { ...observed } })
      )
    );
    expect(response).toMatchObject({
      ok: true,
      result: {
        value: {
          pr: { state },
          timestamps: { created_at: '2026-11-01T09:00:00Z', ...times },
        },
      },
    });
  });

  test('a head selector for any state reads the newest pull request, merged or not', async () => {
    const merged = '2026-11-03T10:00:00Z';
    const github = fakeGitHub({
      pull: pull({ state: 'closed', merged: true, merged_at: merged, closed_at: merged }),
    });
    const response = await run(
      {
        operationId: 'any-state',
        op: 'pr.view',
        selector: { kind: 'head', repo, headRepo: repo, head: 'feature', state: 'any' },
      },
      github
    );
    expect(response).toMatchObject({
      ok: true,
      result: { value: { pr: { number: 7, state: 'merged' } } },
    });
    const listing = github.calls.find(call => call.url.includes('/pulls?'))?.url ?? '';
    expect(new URL(listing).searchParams.get('state')).toBe('all');
    expect(new URL(listing).searchParams.get('sort')).toBe('created');
    expect(new URL(listing).searchParams.get('direction')).toBe('desc');
  });

  test('reports no pull request for a head that has none', async () => {
    const github = fakeGitHub();
    const empty = { ...github, fetch: async () => json([]) };
    const response = await run(
      {
        operationId: 'no-head',
        op: 'pr.view',
        selector: { kind: 'head', repo, headRepo: repo, head: 'gone' },
      },
      empty as ReturnType<typeof fakeGitHub>
    );
    expect(response).toMatchObject({ ok: true, result: { op: 'pr.view', value: null } });
  });
});

describe('GitHub mutations report which of the four outcomes happened', () => {
  const create = {
    operationId: 'create',
    op: 'pr.create',
    repo,
    headRepo: repo,
    head: 'feature',
    headRevision: 'headsha',
    base: 'dev',
    title: 'A title',
    body: 'A body',
    draft: true,
  } satisfies ForgeMutationRequest;

  test('applied: the write is reported only after it reads back', async () => {
    const github = fakeGitHub({ pull: pull({ title: 'stale', body: 'stale', draft: false }) });
    const created = await run(create, github);
    expect(created).toMatchObject({
      ok: true,
      result: { op: 'pr.create', value: { outcome: 'applied', changed: true, pr: { number: 7 } } },
    });

    const edited = await run(
      { operationId: 'edit', op: 'pr.edit', ref, headRevision: 'headsha', body: 'A new body' },
      github
    );
    expect(edited).toMatchObject({
      ok: true,
      result: {
        op: 'pr.edit',
        value: { outcome: 'applied', changed: true, bodyDigest: contentDigest('A new body') },
      },
    });

    const ready = await run({ operationId: 'ready', op: 'pr.ready', ref }, github);
    expect(ready).toMatchObject({
      ok: true,
      result: {
        op: 'pr.ready',
        value: { outcome: 'applied', changed: true, pr: { is_draft: false } },
      },
    });
  });

  test('applied: GitHub may echo the head repository in its registered case', async () => {
    const github = fakeGitHub({
      pull: pull({
        title: 'stale',
        body: 'stale',
        draft: false,
        head: { ref: 'feature', sha: 'headsha', repo: { full_name: 'Archon/Test' } },
      }),
    });
    const created = await run(create, github);
    expect(created).toMatchObject({
      ok: true,
      result: {
        op: 'pr.create',
        value: { outcome: 'applied', pr: { head_repo: { path: 'Archon/Test' } } },
      },
    });
  });

  test('applied with changed false: an already-current write submits nothing', async () => {
    const github = fakeGitHub({ pull: pull({ body: 'same', draft: false }) });
    const edited = await run(
      { operationId: 'edit', op: 'pr.edit', ref, headRevision: 'headsha', body: 'same' },
      github
    );
    expect(edited).toMatchObject({
      ok: true,
      result: {
        op: 'pr.edit',
        value: { outcome: 'applied', changed: false, bodyDigest: contentDigest('same') },
      },
    });
    const ready = await run({ operationId: 'ready', op: 'pr.ready', ref }, github);
    expect(ready).toMatchObject({
      ok: true,
      result: { op: 'pr.ready', value: { outcome: 'applied', changed: false } },
    });
    expect(github.calls.filter(call => call.method !== 'GET')).toEqual([]);
  });

  test('refused: GitHub decided against the request, so nothing was written', async () => {
    const conflict = await run(
      create,
      fakeGitHub({ status: (_url, method) => (method === 'POST' ? 422 : undefined) })
    );
    expect(conflict).toMatchObject({
      ok: false,
      error: { kind: 'conflict', status: 422 },
      mutation: { op: 'pr.create', outcome: 'refused' },
    });

    const merged = await run(
      { operationId: 'ready', op: 'pr.ready', ref },
      fakeGitHub({ pull: pull({ merged: true, state: 'closed' }) })
    );
    expect(merged).toMatchObject({
      ok: false,
      error: { kind: 'conflict' },
      mutation: { op: 'pr.ready', outcome: 'refused', observed: { state: 'merged' } },
    });

    const unmarked = await run(
      { operationId: 'comment', op: 'comment.upsert', ref, marker, body: 'no marker here' },
      fakeGitHub()
    );
    expect(unmarked).toMatchObject({
      ok: false,
      error: { kind: 'invalid_request' },
      mutation: { op: 'comment.upsert', outcome: 'refused' },
    });

    const ambiguous = await run(
      { operationId: 'comment', op: 'comment.upsert', ref, marker, body: report },
      fakeGitHub({
        comments: [
          { id: 1, body: report },
          { id: 2, body: `${marker}\nother` },
        ],
      })
    );
    expect(ambiguous).toMatchObject({
      ok: false,
      error: { kind: 'conflict' },
      mutation: { op: 'comment.upsert', outcome: 'refused' },
    });
  });

  test('applied: a body GitHub stored other than as sent is reported by the stored body', async () => {
    const sent = 'A new body  \nwith trailing spaces  ';
    const stored = 'A new body\nwith trailing spaces';
    const edited = await run(
      { operationId: 'edit', op: 'pr.edit', ref, headRevision: 'headsha', body: sent },
      fakeGitHub({ store: body => body.replace(/[ \t]+$/gm, '') })
    );
    expect(edited).toMatchObject({
      ok: true,
      result: {
        op: 'pr.edit',
        value: { outcome: 'applied', changed: true, bodyDigest: contentDigest(stored) },
      },
    });
  });

  test('verification failed: a silent vendor refusal is never reported as success', async () => {
    const ready = await run(
      { operationId: 'ready', op: 'pr.ready', ref },
      fakeGitHub({ lose: true })
    );
    expect(ready).toMatchObject({
      ok: false,
      mutation: { op: 'pr.ready', outcome: 'verification_failed' },
    });

    const comment = await run(
      { operationId: 'comment', op: 'comment.upsert', ref, marker, body: report },
      fakeGitHub({ lose: true })
    );
    expect(comment).toMatchObject({
      ok: false,
      mutation: { op: 'comment.upsert', outcome: 'verification_failed' },
    });
  });

  test.each([
    ['pr.create', create, 'pull request 7 may exist'],
    [
      'pr.edit',
      {
        operationId: 'edit',
        op: 'pr.edit',
        ref,
        headRevision: 'headsha',
        body: 'A new body',
      } as const,
      'the pull request title or body may have changed',
    ],
    [
      'pr.close',
      { operationId: 'close', op: 'pr.close', ref } as const,
      'the pull request may be closed',
    ],
    [
      'pr.draft',
      { operationId: 'draft', op: 'pr.draft', ref } as const,
      'the pull request draft state may have changed',
    ],
    [
      'comment.upsert',
      { operationId: 'comment', op: 'comment.upsert', ref, marker, body: report } as const,
      'comment 900 may have changed',
    ],
  ] satisfies [string, ForgeMutationRequest, string][])(
    'verification failed: a %s read-back that fails keeps its error and leaveBehind',
    async (_op, request, leaveBehind) => {
      const github = fakeGitHub({ pull: pull({ draft: false }) });
      let wrote = false;
      const response = await run(request, {
        ...github,
        fetch: async (input, init) => {
          const method = init?.method ?? 'GET';
          if (method !== 'GET') wrote = true;
          else if (wrote) return json({ message: 'gone' }, 404);
          return github.fetch(input, init);
        },
      });
      expect(response).toMatchObject({
        ok: false,
        error: { kind: 'not_found', status: 404 },
        mutation: { op: request.op, outcome: 'verification_failed', leaveBehind },
      });
    }
  );

  test('outcome unknown: the request was submitted and its answer was lost', async () => {
    const dropped = await run(create, fakeGitHub({ network: (_url, method) => method === 'POST' }));
    expect(dropped).toMatchObject({
      ok: false,
      error: { kind: 'unavailable' },
      mutation: { op: 'pr.create', outcome: 'outcome_unknown' },
    });

    const server = await run(
      { operationId: 'edit', op: 'pr.edit', ref, headRevision: 'headsha', body: 'A new body' },
      fakeGitHub({ status: (_url, method) => (method === 'PATCH' ? 503 : undefined) })
    );
    expect(server).toMatchObject({
      ok: false,
      mutation: { op: 'pr.edit', outcome: 'outcome_unknown' },
    });
  });

  test('a missing credential refuses every mutation before it reaches GitHub', async () => {
    const response = await handleGithubOperation(create, { token: undefined });
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'no_credential' },
      mutation: { op: 'pr.create', outcome: 'refused' },
    });
  });
});

describe('the canonical comment is one comment across rounds', () => {
  test('creates it once and then edits the same one in place', async () => {
    const github = fakeGitHub({ comments: [{ id: 1, body: 'an unrelated comment' }] });
    const first = await run(
      { operationId: 'round-1', op: 'comment.upsert', ref, marker, body: report },
      github
    );
    expect(first).toMatchObject({
      ok: true,
      result: { op: 'comment.upsert', value: { outcome: 'applied', changed: true } },
    });

    const round2 = `${marker}\nRound 2`;
    const second = await run(
      { operationId: 'round-2', op: 'comment.upsert', ref, marker, body: round2 },
      github
    );
    expect(second).toMatchObject({
      ok: true,
      result: {
        op: 'comment.upsert',
        value: {
          outcome: 'applied',
          changed: true,
          comment: { bodyDigest: contentDigest(round2) },
          markerDigest: contentDigest(marker),
        },
      },
    });
    expect(github.comments).toEqual([
      { id: 1, body: 'an unrelated comment' },
      { id: 900, body: round2 },
    ]);
  });

  test('a comment GitHub echoes in its registered repository case still verifies', async () => {
    const github = fakeGitHub();
    const response = await run(
      {
        operationId: 'case',
        op: 'comment.upsert',
        ref: { repo: { host: 'github.com', path: 'Archon/Test' }, number: 7 },
        marker,
        body: report,
      },
      github
    );
    expect(response).toMatchObject({
      ok: true,
      result: { op: 'comment.upsert', value: { outcome: 'applied', changed: true } },
    });
  });

  test('an unchanged round writes nothing and still verifies', async () => {
    const github = fakeGitHub({ comments: [{ id: 5, body: report }] });
    const response = await run(
      { operationId: 'again', op: 'comment.upsert', ref, marker, body: report },
      github
    );
    expect(response).toMatchObject({
      ok: true,
      result: {
        op: 'comment.upsert',
        value: { outcome: 'applied', changed: false, markerDigest: contentDigest(marker) },
      },
    });
    expect(github.calls.every(call => call.method === 'GET')).toBe(true);
  });
});

describe('GitHub pull request edit', () => {
  const edit = { operationId: 'edit', op: 'pr.edit', ref, headRevision: 'headsha' } as const;

  /** Send `request`, keeping each PATCH payload; `patched` runs once GitHub took the write. */
  async function send(
    request: ForgeMutationRequest,
    github: ReturnType<typeof fakeGitHub>,
    patched?: () => void
  ) {
    const writes: unknown[] = [];
    const response = await run(request, {
      ...github,
      fetch: async (input, init) => {
        const answer = await github.fetch(input, init);
        if (init?.method === 'PATCH') {
          writes.push(JSON.parse(String(init.body)));
          patched?.();
        }
        return answer;
      },
    });
    return { response, writes };
  }

  test('changes title and body in one update', async () => {
    const texts = { title: 'What landed', body: 'The whole change' };
    // One text already current: the other still has to be written.
    for (const stored of [{}, { title: texts.title }, { body: texts.body }]) {
      const { response, writes } = await send(
        { ...edit, ...texts },
        fakeGitHub({ pull: pull(stored) })
      );
      expect(response).toMatchObject({
        ok: true,
        result: {
          op: 'pr.edit',
          value: {
            outcome: 'applied',
            changed: true,
            pr: { head_revision: 'headsha' },
            titleDigest: contentDigest(texts.title),
            bodyDigest: contentDigest(texts.body),
          },
        },
      });
      expect(writes).toEqual([texts]);
    }
  });

  test('a title alone leaves the body as it is', async () => {
    const github = fakeGitHub();
    const { response, writes } = await send({ ...edit, title: 'What landed' }, github);
    expect(response).toMatchObject({
      ok: true,
      result: { value: { changed: true, bodyDigest: contentDigest('A body') } },
    });
    expect(writes).toEqual([{ title: 'What landed' }]);
    expect(github.state).toMatchObject({ title: 'What landed', body: 'A body' });
  });

  test('refuses text written for another head, even text that is already stored', async () => {
    for (const title of ['What landed', 'A title']) {
      const { response, writes } = await send(
        { ...edit, headRevision: 'oldsha', title },
        fakeGitHub()
      );
      expect(response).toMatchObject({
        ok: false,
        error: { kind: 'conflict', message: expect.stringMatching(/headsha.*oldsha/) },
        mutation: { op: 'pr.edit', outcome: 'refused', observed: { head_revision: 'headsha' } },
      });
      expect(writes).toEqual([]);
    }
  });

  test('waits for GitHub to report a head that was just pushed', async () => {
    const github = fakeGitHub({ pull: pull({ head: { ...pull().head, sha: 'oldsha' } }) });
    const waits: number[] = [];
    const response = await handleGithubOperation(
      { ...edit, title: 'What landed' },
      {
        token: 'token',
        fetch: github.fetch,
        sleep: async ms => {
          waits.push(ms);
          if (waits.length === 2) github.state.head.sha = 'headsha';
        },
      }
    );
    expect(response).toMatchObject({
      ok: true,
      result: { value: { changed: true, pr: { head_revision: 'headsha' } } },
    });
    expect(waits).toHaveLength(2);
    expect(github.calls.filter(call => call.method === 'PATCH')).toHaveLength(1);
  });

  test('a head that moved during the edit is a verification failure', async () => {
    const github = fakeGitHub();
    const { response } = await send({ ...edit, title: 'What landed' }, github, () => {
      github.state.head.sha = 'newsha';
    });
    expect(response).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining('newsha') },
      mutation: { outcome: 'verification_failed', observed: { head_revision: 'newsha' } },
    });
  });
});

test('passes the public mutation conformance kit for every outcome', async () => {
  const cases = [
    {
      name: 'applied',
      github: fakeGitHub(),
      request: {
        operationId: 'c-applied',
        op: 'pr.edit',
        ref,
        headRevision: 'headsha',
        body: 'next',
      },
      expectedOutcome: 'applied' as const,
    },
    {
      name: 'refused',
      github: fakeGitHub({
        status: (_url: string, method: string) => (method === 'PATCH' ? 403 : undefined),
      }),
      request: {
        operationId: 'c-refused',
        op: 'pr.edit',
        ref,
        headRevision: 'headsha',
        body: 'next',
      },
      expectedOutcome: 'refused' as const,
    },
    {
      name: 'verification failed',
      github: fakeGitHub({ lose: true }),
      request: { operationId: 'c-unverified', op: 'pr.ready', ref },
      expectedOutcome: 'verification_failed' as const,
    },
    {
      name: 'outcome unknown',
      github: fakeGitHub({
        status: (_url: string, method: string) => (method === 'PATCH' ? 502 : undefined),
      }),
      request: {
        operationId: 'c-unknown',
        op: 'pr.edit',
        ref,
        headRevision: 'headsha',
        body: 'next',
      },
      expectedOutcome: 'outcome_unknown' as const,
    },
    {
      name: 'title and body applied',
      github: fakeGitHub(),
      request: {
        operationId: 'c-both',
        op: 'pr.edit',
        ref,
        headRevision: 'headsha',
        title: 'next title',
        body: 'next',
      },
      expectedOutcome: 'applied' as const,
    },
    {
      name: 'title only applied',
      github: fakeGitHub(),
      request: {
        operationId: 'c-title',
        op: 'pr.edit',
        ref,
        headRevision: 'headsha',
        title: 'next title',
      },
      expectedOutcome: 'applied' as const,
    },
    {
      name: 'edit for another head refused',
      github: fakeGitHub(),
      request: {
        operationId: 'c-moved',
        op: 'pr.edit',
        ref,
        headRevision: 'oldsha',
        title: 'next title',
      },
      expectedOutcome: 'refused' as const,
      expectedError: { kind: 'conflict' as const },
    },
    {
      name: 'title not stored',
      github: fakeGitHub({ lose: true }),
      request: {
        operationId: 'c-lost-title',
        op: 'pr.edit',
        ref,
        headRevision: 'headsha',
        title: 'next title',
      },
      expectedOutcome: 'verification_failed' as const,
    },
  ] satisfies (ForgeMutationConformanceCase & { github: ReturnType<typeof fakeGitHub> })[];

  const failures = await runForgeMutationConformance(
    async request => {
      const fixture = cases.find(entry => entry.request.operationId === request.operationId);
      if (!fixture) throw new Error(`unknown conformance request ${request.operationId}`);
      return run(request, fixture.github);
    },
    githubPluginMetadata,
    cases
  );
  expect(failures).toEqual([]);
});

const mergeRequest = {
  operationId: 'merge',
  op: 'pr.merge',
  ref,
  method: 'squash',
  conditions: { head: 'headsha' },
} satisfies ForgeMutationRequest;

test.each(['merge', 'squash'] as const)(
  'merges with %s and the exact approved head, then reads ordered landed evidence',
  async method => {
    const github = mergeGitHub();
    const failures = await runForgeMutationConformance(
      request => handleGithubOperation(request, { token: 'token', fetch: github.fetch }),
      githubPluginMetadata,
      [{ name: method, request: { ...mergeRequest, method }, expectedOutcome: 'applied' }]
    );
    expect(failures).toEqual([]);
    expect(github.writes).toEqual([{ sha: 'headsha', merge_method: method }]);
    const response = await handleGithubOperation(
      { ...mergeRequest, method },
      { token: 'token', fetch: mergeGitHub().fetch }
    );
    expect(response).toMatchObject({
      ok: true,
      result: {
        value: {
          landed: { commit: 'landed', tree: 'landed-tree', parents: ['base', 'headsha'] },
          enforcedConditions: ['head'],
          // The merge time comes from the read-back after the merge, not from the host.
          merged_at: MERGED_AT,
        },
      },
    });
  }
);

test('merge refuses stale and unsupported conditions before writing', async () => {
  // Unsupported conditions at the current head, so only the condition check can refuse them.
  for (const [conditions, stale] of [
    [{ head: 'headsha', base: 'base' }, false],
    [{ head: 'headsha', tree: 'tree' }, false],
    [{ head: 'headsha' }, true],
  ] as const) {
    const github = mergeGitHub({ stale });
    const response = await handleGithubOperation(
      { ...mergeRequest, conditions },
      { token: 'token', fetch: github.fetch }
    );
    expect(response).toMatchObject({ ok: false, mutation: { outcome: 'refused' } });
    expect(github.writes).toEqual([]);
  }
});

test('merge refuses a pull request merged earlier and reports the facts of that merge', async () => {
  const github = mergeGitHub({ alreadyMerged: true });
  const response = await handleGithubOperation(mergeRequest, {
    token: 'token',
    fetch: github.fetch,
  });
  expect(forgeResponseSchema.parse(response)).toMatchObject({
    ok: false,
    mutation: {
      outcome: 'refused',
      observed: { state: 'merged' },
      merge: { landed: { commit: 'landed' }, merged_at: MERGED_AT },
    },
  });
  expect(github.writes).toEqual([]);
  // Without a merge time from the forge, none is supplied; a close time never stands in.
  const untimed = await handleGithubOperation(mergeRequest, {
    token: 'token',
    fetch: mergeGitHub({ alreadyMerged: true, noMergeTime: true }).fetch,
  });
  expect(untimed).toMatchObject({ ok: false, mutation: { observed: { state: 'merged' } } });
  expect(untimed.ok ? undefined : untimed.mutation?.merge).not.toHaveProperty('merged_at');
});

test.each([
  [{ status: 409 }, 'refused'],
  [{ lost: true }, 'outcome_unknown'],
  [{ commitMismatch: true }, 'verification_failed'],
  [{ readFailed: true }, 'verification_failed'],
  [{ mergedFalse: true }, 'refused'],
] as const)('merge reports truthful failure evidence for %j', async (options, outcome) => {
  const github = mergeGitHub(options);
  const response = await handleGithubOperation(mergeRequest, {
    token: 'token must never escape',
    fetch: github.fetch,
  });
  expect(response).toMatchObject({
    ok: false,
    mutation: { outcome, merge: { method: 'squash', conditions: { head: 'headsha' } } },
  });
  expect(JSON.stringify(response)).not.toContain('token must never escape');
  expect(github.writes).toHaveLength(1);
});

/** Merges against a GitHub whose waits are recorded, not slept. */
async function pacedMerge(options: Parameters<typeof mergeGitHub>[0]) {
  const github = mergeGitHub(options);
  const waits: number[] = [];
  const response = await handleGithubOperation(mergeRequest, {
    token: 'token',
    fetch: github.fetch,
    sleep: async ms => void waits.push(ms),
  });
  expect(github.writes).toHaveLength(1);
  return { response, waits };
}

/** Before the merge shows, GitHub reports a test merge's commit on the open pull request. */
const stillOpen = {
  state: 'open',
  merged: false,
  merged_at: null,
  closed_at: null,
  merge_commit_sha: 'test-merge',
} as const;

test.each([
  ['still open', stillOpen],
  ['merged without its commit', { merge_commit_sha: null }],
] as const)(
  'a merge whose first read-back shows it %s is applied once the read catches up',
  async (_shows, readBack) => {
    const { response, waits } = await pacedMerge({ readBacks: [readBack] });
    expect(response).toMatchObject({
      ok: true,
      result: { value: { outcome: 'applied', landed: { commit: 'landed' }, merged_at: MERGED_AT } },
    });
    expect(waits).toHaveLength(1);
  }
);

test('a merge that never shows is unverified after a bounded wait and reports no landed commit', async () => {
  const { response, waits } = await pacedMerge({ readBacks: Array(100).fill(stillOpen) });
  expect(response).toMatchObject({
    ok: false,
    mutation: {
      outcome: 'verification_failed',
      observed: { state: 'open' },
      merge: { landed: { commit: null } },
    },
  });
  const waited = waits.reduce((sum, ms) => sum + ms, 0);
  expect(waited).toBeGreaterThan(0);
  expect(waited).toBeLessThanOrEqual(15_000);
});

test('a merge that reads back as another commit is unverified at once and names both', async () => {
  const { response, waits } = await pacedMerge({ readBacks: [{ merge_commit_sha: 'elsewhere' }] });
  expect(response).toMatchObject({ ok: false, mutation: { outcome: 'verification_failed' } });
  const message = response.ok ? '' : response.error.message;
  expect(message).toContain('landed');
  expect(message).toContain('elsewhere');
  expect(waits).toEqual([]);
});

test('a merge that reads back at another head is unverified at once', async () => {
  const { response, waits } = await pacedMerge({
    readBacks: [{ head: { ...pull().head, sha: 'other' } }],
  });
  expect(response).toMatchObject({ ok: false, mutation: { outcome: 'verification_failed' } });
  expect(waits).toEqual([]);
});

test('a merge refused by a rate limit is refused, with when the limit ends', async () => {
  const reset = Math.floor(Date.now() / 1000) + 3600;
  const github = mergeGitHub({
    status: 403,
    headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) },
  });
  const failures = await runForgeMutationConformance(
    request => handleGithubOperation(request, { token: 'token', fetch: github.fetch }),
    githubPluginMetadata,
    [
      {
        name: 'rate-limited merge',
        request: mergeRequest,
        expectedOutcome: 'refused',
        expectedError: { kind: 'rate_limited', retryAt: new Date(reset * 1000).toISOString() },
      },
    ]
  );
  expect(failures).toEqual([]);
  expect(github.writes).toHaveLength(1);
});

test('a merge whose read-back fails keeps the read-back error on verification_failed', async () => {
  // pr.merge has no read-back catch of its own, so this goes through lifecycle's.
  const response = await handleGithubOperation(mergeRequest, {
    token: 'token',
    fetch: mergeGitHub({ readFailed: true }).fetch,
  });
  expect(response).toMatchObject({
    ok: false,
    error: { kind: 'unavailable', status: 500 },
    mutation: { outcome: 'verification_failed', leaveBehind: 'the acknowledged write may remain' },
  });
});

test('unavailable supplemental merge evidence remains explicitly null', async () => {
  expect(
    await handleGithubOperation(mergeRequest, {
      token: 'token',
      fetch: mergeGitHub({ supplementalMissing: true }).fetch,
    })
  ).toMatchObject({
    ok: true,
    result: {
      value: { landed: { commit: 'landed', tree: null, parents: null }, merged_at: MERGED_AT },
    },
  });
});

const selected = (id: number, runId = 100) => ({
  unit: { kind: 'check' as const, id: String(id), name: 'same-name' },
  rerun: { id: String(runId), attempt: 1 },
});
const rerunRequest = {
  operationId: 'rerun',
  op: 'checks.rerun',
  ref,
  revision: 'headsha',
  units: [selected(1), selected(2)],
} satisfies ForgeMutationRequest;
test('reruns failed jobs once per owning run and verifies a newer attempt', async () => {
  const github = rerunGitHub();
  const failures = await runForgeMutationConformance(
    request => handleGithubOperation(request, { token: 'token', fetch: github.fetch }),
    githubPluginMetadata,
    [{ name: 'rerun', request: rerunRequest, expectedOutcome: 'applied' }]
  );
  expect(failures).toEqual([]);
  expect(github.posted).toEqual(['100']);
});

test('unsupported later units prevent every rerun write', async () => {
  const github = rerunGitHub();
  const units = [
    ...rerunRequest.units,
    { unit: { kind: 'commit_status' as const, id: 'status', name: 'status' }, rerun: null },
  ];
  expect(
    await handleGithubOperation({ ...rerunRequest, units }, { token: 'token', fetch: github.fetch })
  ).toMatchObject({
    ok: false,
    error: { kind: 'unsupported_op' },
    mutation: { outcome: 'refused' },
  });
  expect(github.posted).toEqual([]);
});

test.each([
  { check: { app: { slug: 'another-app' } } },
  { check: { head_sha: 'old' } },
  { check: { status: 'in_progress' } },
  { check: { conclusion: 'success' } },
  { run: { check_suite_id: 99 } },
  { run: { run_attempt: 2 } },
  { run: { head_sha: 'old' } },
])('invalid check/run association is refused with zero writes: %j', async options => {
  const github = rerunGitHub(options);
  expect(
    await handleGithubOperation(rerunRequest, { token: 'token', fetch: github.fetch })
  ).toMatchObject({ ok: false, mutation: { outcome: 'refused' } });
  expect(github.posted).toEqual([]);
});

test('a rerun whose newer attempt appears after the first read-back is applied', async () => {
  const github = rerunGitHub({ staleReads: 2 });
  const waits: number[] = [];
  const response = await handleGithubOperation(rerunRequest, {
    token: 'token',
    fetch: github.fetch,
    sleep: async ms => void waits.push(ms),
  });
  expect(response).toMatchObject({
    ok: true,
    result: { value: { outcome: 'applied', units: [{ rerun: { id: '100', attempt: 2 } }, {}] } },
  });
  expect(waits).toHaveLength(2);
  expect(github.posted).toEqual(['100']);
});

test('an accepted rerun whose newer attempt never appears is unverified, not refused', async () => {
  const github = rerunGitHub({ oldAttempt: true });
  let waited = 0;
  const response = await handleGithubOperation(rerunRequest, {
    token: 'token',
    fetch: github.fetch,
    sleep: async ms => void (waited += ms),
  });
  expect(response).toMatchObject({
    ok: false,
    error: { kind: 'invalid_response' },
    mutation: {
      outcome: 'verification_failed',
      leaveBehind: expect.any(String),
      rerun: { requested: rerunRequest.units, observed: [] },
    },
  });
  // The wait stays well inside the 30 second limit the host gives a plugin process.
  expect(waited).toBeGreaterThan(0);
  expect(waited).toBeLessThanOrEqual(15_000);
  expect(github.posted).toEqual(['100']);
});

test('an accepted rerun whose read-back request fails is unverified', async () => {
  const github = rerunGitHub({ readFailed: true });
  expect(
    await handleGithubOperation(rerunRequest, { token: 'token', fetch: github.fetch })
  ).toMatchObject({ ok: false, mutation: { outcome: 'verification_failed' } });
  expect(github.posted).toEqual(['100']);
});

test.each([
  [403, 'verification_failed'],
  [undefined, 'outcome_unknown'],
] as const)(
  'partial reruns retain observed attempts and stop on a later failure (%s)',
  async (failureStatus, outcome) => {
    const github = rerunGitHub({ failureGroup: '200', failureStatus });
    const units = [selected(1), selected(3, 200), selected(4, 300)];
    // The third group must also validate before the first submission.
    const fetch = async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith('/check-runs/4'))
        return json({
          id: 4,
          name: 'same-name',
          head_sha: 'headsha',
          status: 'completed',
          conclusion: 'failure',
          app: { slug: 'github-actions' },
          check_suite: { id: 300 },
        });
      return github.fetch(input, init);
    };
    const response = await handleGithubOperation(
      { ...rerunRequest, units },
      { token: 'token', fetch }
    );
    expect(response).toMatchObject({
      ok: false,
      mutation: {
        outcome,
        rerun: { observed: [{ unit: units[0].unit, rerun: { id: '100', attempt: 2 } }] },
      },
    });
    expect(github.posted).toEqual(['100', '200']);
  }
);

test('reviews paginate submissions and root diff comments, retaining author and commit', async () => {
  const item = {
    id: 1,
    html_url: 'https://github.com/a/b/pull/7#review-1',
    body: 'private body',
    user: { id: 2, login: 'reviewer', type: 'User' },
    commit_id: 'headsha',
    state: 'COMMENTED',
    submitted_at: '2026-10-06T10:00:00Z',
    created_at: '2026-10-06T10:00:00Z',
  };
  const comment = { ...item, path: 'a.ts' };
  const calls: string[] = [];
  const response = await handleGithubOperation(
    { operationId: 'reviews', op: 'pr.reviews', ref },
    {
      token: 'token',
      fetch: async input => {
        const url = String(input);
        calls.push(url);
        if (url.includes('/reviews'))
          return json(
            url.endsWith('page=1')
              ? Array.from({ length: 100 }, (_, id) => ({ ...item, id }))
              : [
                  { ...item, id: 101, state: 'PENDING' },
                  { ...item, id: 102, state: 'DISMISSED' },
                ]
          );
        return json([
          { ...comment, state: undefined },
          { ...comment, id: 2, in_reply_to_id: 1 },
          { ...comment, id: 3, user: null, commit_id: null, created_at: null },
          { ...comment, id: 4, user: { id: 3, login: 'ci[bot]', type: 'Bot' } },
          { ...comment, id: 5, user: { id: 4, login: 'acme', type: 'Organization' } },
          { ...comment, id: 6, user: { id: 5, login: 'old' } },
          { ...comment, id: 7, user: { id: 6, login: 'ghost', type: 'Mannequin' } },
        ]);
      },
    }
  );
  expect(response).toMatchObject({ ok: true, result: { op: 'pr.reviews' } });
  if (!response.ok || response.result.op !== 'pr.reviews') throw new Error('expected reviews');
  expect(response.result.value.items).toHaveLength(107);
  const items = response.result.value.items;
  expect(items.at(-6)).toMatchObject({
    kind: 'review_comment',
    author: { host: repo.host, id: '2', login: 'reviewer', type: 'user' },
    commit: 'headsha',
    state: null,
  });
  expect(items.at(-5)).toMatchObject({
    author: null,
    commit: null,
    createdAt: null,
  });
  expect(items.slice(-4).map(entry => entry.author?.type)).toEqual([
    'bot',
    'organization',
    null,
    null,
  ]);
  expect(forgeResponseSchema.safeParse(response).success).toBe(true);
  expect(calls.some(url => url.endsWith('page=2'))).toBe(true);
});

test('a moved PR head refuses reruns of otherwise valid historical checks without writing', async () => {
  const github = rerunGitHub({ prHead: 'new-head' });
  expect(
    await handleGithubOperation(rerunRequest, { token: 'token', fetch: github.fetch })
  ).toMatchObject({ ok: false, mutation: { outcome: 'refused' } });
  expect(github.posted).toEqual([]);
});

test.each([
  { user: { id: 2, login: '   ' } },
  { commit_id: '' },
  { submitted_at: 'invalid-timestamp' },
])('invalid review facts return a contract-valid failure: %j', async invalid => {
  const response = await handleGithubOperation(
    { operationId: 'reviews', op: 'pr.reviews', ref },
    {
      token: 'token must never escape',
      fetch: async () =>
        json([
          {
            id: 1,
            html_url: 'https://github.com/archon/test/pull/7#review-1',
            body: 'private body',
            user: { id: 2, login: 'reviewer' },
            commit_id: 'headsha',
            state: 'COMMENTED',
            submitted_at: '2026-10-06T10:00:00Z',
            created_at: '2026-10-06T10:00:00Z',
            ...invalid,
          },
        ]),
    }
  );
  expect(response).toMatchObject({ ok: false, error: { kind: 'forge_error' } });
  expect(forgeResponseSchema.safeParse(response).success).toBe(true);
  expect(JSON.stringify(response)).not.toContain('token must never escape');
  expect(JSON.stringify(response)).not.toContain('private body');
});

test.each(['pr.ready', 'pr.draft'] as const)(
  '%s requires acknowledgement of the selected mutation before read-back',
  async op => {
    const github = fakeGitHub({ pull: pull({ draft: op === 'pr.ready' }) });
    const otherMutation =
      op === 'pr.ready' ? 'convertPullRequestToDraft' : 'markPullRequestReadyForReview';
    let reads = 0;
    const response = await handleGithubOperation(
      { operationId: 'draft-state', op, ref },
      {
        token: 'token',
        fetch: async (input, init) => {
          if (init?.method === 'POST')
            return json({ data: { [otherMutation]: { pullRequest: { id: 'PR_node' } } } });
          reads++;
          return github.fetch(input, init);
        },
      }
    );
    expect(response).toMatchObject({ ok: false, mutation: { op, outcome: 'outcome_unknown' } });
    expect(reads).toBe(1);
  }
);

describe('GitHub draft transition read-back', () => {
  const cases = [
    ['pr.draft', false],
    ['pr.ready', true],
  ] as const;

  /**
   * A GitHub whose sleep yields before it resolves and whose reads fail while a sleep is
   * pending, so a poller that reads again without awaiting its wait fails these tests.
   */
  function pacedGitHub(options: Parameters<typeof fakeGitHub>[0]) {
    const github = fakeGitHub(options);
    const waits: number[] = [];
    let sleeping = false;
    return {
      github,
      waits,
      options: {
        token: 'token',
        fetch: async (input: string | URL | Request, init?: RequestInit) => {
          if (sleeping) throw new Error('read while the read-back wait was pending');
          return github.fetch(input, init);
        },
        sleep: async (ms: number) => {
          waits.push(ms);
          sleeping = true;
          await Promise.resolve();
          sleeping = false;
        },
      },
    };
  }

  test.each(cases)(
    '%s whose read-back lags the acknowledged write is applied once GitHub shows it',
    async (op, startDraft) => {
      const { github, waits, options } = pacedGitHub({
        pull: pull({ draft: startDraft }),
        staleReads: 2,
      });
      const response = await handleGithubOperation(
        { operationId: 'draft-state', op, ref },
        options
      );
      expect(response).toMatchObject({
        ok: true,
        result: {
          op,
          value: { outcome: 'applied', changed: true, pr: { is_draft: !startDraft } },
        },
      });
      expect(waits).toHaveLength(2);
      expect(github.calls.filter(call => call.method !== 'GET')).toHaveLength(1);
    }
  );

  test.each(cases)(
    '%s whose read-back never catches up is unverified after a bounded wait',
    async (op, startDraft) => {
      const { github, waits, options } = pacedGitHub({
        pull: pull({ draft: startDraft }),
        lose: true,
      });
      const response = await handleGithubOperation(
        { operationId: 'draft-state', op, ref },
        options
      );
      const waited = waits.reduce((sum, ms) => sum + ms, 0);
      expect(response).toMatchObject({
        ok: false,
        error: { kind: 'invalid_response' },
        mutation: {
          op,
          outcome: 'verification_failed',
          leaveBehind: 'the pull request draft state may have changed',
          observed: { is_draft: startDraft },
        },
      });
      expect(waited).toBeGreaterThan(0);
      expect(waited).toBeLessThanOrEqual(15_000);
      expect(github.calls.filter(call => call.method !== 'GET')).toHaveLength(1);
    }
  );
});

describe('GitHub draft conversion', () => {
  const request = { operationId: 'draft', op: 'pr.draft', ref } satisfies ForgeMutationRequest;

  test.each([false, true])('verifies draft state from initial draft=%s', async draft => {
    const github = fakeGitHub({ pull: pull({ draft }) });
    expect(await run(request, github)).toMatchObject({
      ok: true,
      result: {
        op: 'pr.draft',
        value: { outcome: 'applied', changed: !draft, pr: { state: 'open', is_draft: true } },
      },
    });
    expect(github.calls.filter(call => call.method === 'POST')).toHaveLength(draft ? 0 : 1);
  });

  test.each([false, true])('refuses closed PRs (merged=%s) without writing', async merged => {
    const github = fakeGitHub({ pull: pull({ state: 'closed', merged, draft: false }) });
    expect(await run(request, github)).toMatchObject({
      ok: false,
      mutation: {
        op: 'pr.draft',
        outcome: 'refused',
        observed: { state: merged ? 'merged' : 'closed' },
      },
    });
    expect(github.calls.every(call => call.method === 'GET')).toBe(true);
  });

  test.each([
    ['mismatch', 'verification_failed'],
    ['read failure', 'verification_failed'],
    ['lost response', 'outcome_unknown'],
    ['authorization', 'refused'],
    ['GraphQL errors', 'outcome_unknown'],
    ['wrong acknowledgement', 'outcome_unknown'],
    ['closed read-back', 'verification_failed'],
  ] as const)('reports %s truthfully', async (mode, outcome) => {
    let posted = false;
    const waits: number[] = [];
    const github = fakeGitHub({ pull: pull({ draft: false }), lose: mode === 'mismatch' });
    const response = await handleGithubOperation(request, {
      token: 'secret-token',
      sleep: async ms => void waits.push(ms),
      fetch: async (input, init) => {
        if (init?.method === 'POST') {
          posted = true;
          if (mode === 'lost response') throw new Error('secret-token');
          if (mode === 'authorization') return json({}, 403);
          if (mode === 'GraphQL errors') return json({ errors: [{ message: 'secret-token' }] });
          if (mode === 'wrong acknowledgement')
            return json({ data: { convertPullRequestToDraft: { pullRequest: { id: 'wrong' } } } });
        } else if (posted) {
          if (mode === 'read failure') return json({}, 500);
          if (mode === 'closed read-back') return json(pull({ state: 'closed' }));
        }
        return github.fetch(input, init);
      },
    });
    expect(response).toMatchObject({ ok: false, mutation: { op: 'pr.draft', outcome } });
    expect(forgeResponseSchema.safeParse(response).success).toBe(true);
    expect(JSON.stringify(response)).not.toContain('secret-token');
    // Only a pull request still open in its old draft state waits for the read-back to catch up.
    expect(waits.length > 0).toBe(mode === 'mismatch');
  });
});

test('a mutation GitHub answers 502 is sent once and keeps its unknown outcome', async () => {
  const github = fakeGitHub({
    status: (_url: string, method: string) => (method === 'PATCH' ? 502 : undefined),
  });
  const response = await handleGithubOperation(
    { operationId: 'edit', op: 'pr.edit', ref, headRevision: 'headsha', body: 'next' },
    { token: 'token', fetch: github.fetch }
  );
  expect(response).toMatchObject({
    ok: false,
    error: { kind: 'unavailable', status: 502 },
    mutation: { outcome: 'outcome_unknown' },
  });
  expect(github.calls.filter(call => call.method === 'PATCH')).toHaveLength(1);
});

describe('GitHub pull request close', () => {
  const request = { operationId: 'close', op: 'pr.close', ref } satisfies ForgeMutationRequest;

  test('closes an open pull request with one state update and nothing else', async () => {
    const github = fakeGitHub();
    const writes: unknown[] = [];
    const response = await handleGithubOperation(request, {
      token: 'token',
      fetch: async (input, init) => {
        if (init?.method && init.method !== 'GET')
          writes.push({
            url: String(input),
            method: init.method,
            body: JSON.parse(String(init.body)),
          });
        return github.fetch(input, init);
      },
    });
    expect(response).toMatchObject({
      ok: true,
      result: {
        op: 'pr.close',
        value: { outcome: 'applied', changed: true, pr: { state: 'closed' } },
      },
    });
    // No merge, no branch deletion, no comment: one PATCH to the pull request.
    expect(writes).toEqual([
      { url: expect.stringMatching(/\/pulls\/7$/), method: 'PATCH', body: { state: 'closed' } },
    ]);
  });

  test.each([
    [
      false,
      { ok: true, result: { op: 'pr.close', value: { changed: false, pr: { state: 'closed' } } } },
    ],
    [
      true,
      {
        ok: false,
        error: { kind: 'conflict' },
        mutation: { op: 'pr.close', outcome: 'refused', observed: { state: 'merged' } },
      },
    ],
  ] as const)('a closed pull request (merged=%s) is not written', async (merged, expected) => {
    const github = fakeGitHub({ pull: pull({ state: 'closed', merged }) });
    expect(await run(request, github)).toMatchObject(expected);
    expect(github.calls.every(call => call.method === 'GET')).toBe(true);
  });

  test('a read-back that is still open is not reported as closed', async () => {
    expect(await run(request, fakeGitHub({ lose: true }))).toMatchObject({
      ok: false,
      mutation: { op: 'pr.close', outcome: 'verification_failed', observed: { state: 'open' } },
    });
  });
});
