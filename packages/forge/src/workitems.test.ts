import { expect, test } from 'bun:test';
import { matchesForgeOperationResponse } from './response-match';
import {
  contentDigest,
  forgeAuditResponse,
  forgeOperationAuditSchema,
  forgeRequestSchema,
  forgeResponseSchema,
  type ForgeRequest,
  type ForgeResponse,
} from './operations';
const repo = { host: 'forge.example', path: 'group/team/repo' };
const ref = { repo, number: 3 };
const marker = '<!-- marker -->';
const create = {
  operationId: 'create',
  op: 'workitem.create',
  repo,
  title: 'secret title',
  body: `${marker}\nsecret body`,
  marker,
} satisfies ForgeRequest;
const metadata = {
  protocol: 1,
  name: 'test',
  version: '1',
  forge: 'test',
  hosts: [repo.host],
  capabilities: [],
  token_env: [],
} as const;
const plugin = { ...metadata, hosts: [...metadata.hosts], capabilities: [], token_env: [] };
const item = {
  ref,
  kind: 'issue',
  url: 'https://forge.example/group/team/repo/issues/3',
  state: 'open',
} as const;
const response = (op: string, target: unknown, facts: object, changed = true): ForgeResponse =>
  forgeResponseSchema.parse({
    operationId: 'create',
    ok: true,
    result: { op, value: { target, outcome: 'applied', changed, ...facts } },
  });
const matches = (request: ForgeRequest, result: ForgeResponse): boolean =>
  matchesForgeOperationResponse(request, result, plugin, {
    repository: repo.host,
    selected: repo.host,
    aliased: false,
  });
const facts = {
  workitem: item,
  markerDigest: contentDigest(marker),
  titleDigest: contentDigest(create.title),
  bodyDigest: contentDigest(create.body),
};

test('create proof distinguishes fresh content from recovery without exposing authored content', () => {
  const result = response(create.op, repo, facts);
  expect(matches(create, result)).toBe(true);
  for (const changed of [
    { titleDigest: contentDigest('wrong') },
    { markerDigest: contentDigest('wrong') },
    { workitem: { ...item, ref: { ...ref, repo: { ...repo, path: 'other/repo' } } } },
    { workitem: { ...item, state: 'closed' } },
  ]) {
    expect(matches(create, response(create.op, repo, { ...facts, ...changed }))).toBe(false);
  }
  expect(
    matches(
      create,
      response(
        create.op,
        repo,
        {
          ...facts,
          titleDigest: contentDigest('edited'),
          bodyDigest: contentDigest('edited'),
          workitem: { ...item, state: 'closed' },
        },
        false
      )
    )
  ).toBe(true);
  expect(
    matches(
      create,
      response(create.op, repo, { ...facts, markerDigest: contentDigest('wrong') }, false)
    )
  ).toBe(false);
  const audit = JSON.stringify(forgeAuditResponse(result));
  expect(audit).not.toContain(create.title);
  expect(audit).not.toContain(create.body);
  expect(audit).not.toContain(marker);
});

test('label proof verifies exact set, target and issue kind', () => {
  const request = {
    operationId: 'labels',
    op: 'workitem.labels.set',
    ref,
    labels: ['a', 'b'],
  } satisfies ForgeRequest;
  expect(matches(request, response(request.op, ref, { workitem: item, labels: ['b', 'a'] }))).toBe(
    true
  );
  for (const labels of [[], ['a'], ['a', 'b', 'other']])
    expect(matches(request, response(request.op, ref, { workitem: item, labels }))).toBe(false);
  expect(
    matches(
      request,
      response(request.op, ref, {
        workitem: { ...item, ref: { ...ref, number: 4 } },
        labels: request.labels,
      })
    )
  ).toBe(false);
  expect(() =>
    response(request.op, ref, { workitem: { ...item, kind: 'pr' }, labels: request.labels })
  ).toThrow();
});

test('label ensure proof permits existing metadata but verifies newly authored metadata', () => {
  const request = forgeRequestSchema.parse({
    operationId: 'label',
    op: 'repo.label.ensure',
    repo,
    name: 'name',
    color: 'ABCDEF',
    description: 'secret description',
  });
  if (request.op !== 'repo.label.ensure') throw new Error('expected ensure');
  expect(request.color).toBe('abcdef');
  const label = {
    name: request.name,
    color: request.color,
    descriptionDigest: contentDigest(request.description),
  };
  expect(matches(request, response(request.op, repo, { label }))).toBe(true);
  expect(
    matches(
      request,
      response(request.op, repo, {
        label: { ...label, descriptionDigest: contentDigest('different') },
      })
    )
  ).toBe(false);
  expect(
    matches(
      request,
      response(
        request.op,
        repo,
        { label: { ...label, descriptionDigest: contentDigest('different') } },
        false
      )
    )
  ).toBe(true);
  expect(
    matches(request, response(request.op, repo, { label: { ...label, name: 'other' } }, false))
  ).toBe(false);
  expect(JSON.stringify(forgeAuditResponse(response(request.op, repo, { label })))).not.toContain(
    request.description
  );
});

test('new failure observations cannot claim an unrelated target', () => {
  const failed = forgeResponseSchema.parse({
    operationId: create.operationId,
    ok: false,
    error: { kind: 'conflict', message: 'no' },
    mutation: {
      op: create.op,
      target: repo,
      outcome: 'refused',
      workitem: { ...item, ref: { ...ref, repo: { ...repo, path: 'wrong' } } },
    },
  });
  expect(matches(create, failed)).toBe(false);
  expect(
    matches(create, {
      operationId: create.operationId,
      ok: false,
      error: { kind: 'conflict', message: 'no' },
    })
  ).toBe(false);
});

test('request schemas enforce canonical marker and unique labels, old item views retain compatibility', () => {
  expect(forgeRequestSchema.safeParse(create).success).toBe(true);
  for (const marker of ['', 'different', 'two\nlines'])
    expect(forgeRequestSchema.safeParse({ ...create, marker }).success).toBe(false);
  expect(
    forgeRequestSchema.safeParse({
      operationId: 'labels',
      op: 'workitem.labels.set',
      ref,
      labels: ['same', 'same'],
    }).success
  ).toBe(false);
  expect(
    forgeRequestSchema.safeParse({
      operationId: 'labels',
      op: 'workitem.labels.set',
      ref,
      labels: [''],
    }).success
  ).toBe(false);
  expect(
    forgeResponseSchema.safeParse({
      operationId: 'view',
      ok: true,
      result: { op: 'workitem.view', value: { ...item, title: '', body: '' } },
    }).success
  ).toBe(true);
});

test('repository list responses must echo the requested repository', () => {
  const request = { operationId: 'list', op: 'repo.labels.list', repo } satisfies ForgeRequest;
  const result: ForgeResponse = {
    operationId: 'list',
    ok: true,
    result: { op: request.op, value: { repo, labels: [{ name: 'label' }] } },
  };
  expect(matches(request, result)).toBe(true);
  expect(
    matches(request, {
      ...result,
      result: { op: request.op, value: { repo: { ...repo, path: 'wrong' }, labels: [] } },
    })
  ).toBe(false);
});

test('single-label proof verifies subject kind, identity and the one label', () => {
  const pr = { ...item, kind: 'pr' } as const;
  const add = {
    operationId: 'add',
    op: 'workitem.label.add',
    subject: { kind: 'pr', ref },
    name: 'queued',
  } satisfies ForgeRequest;
  const remove = { ...add, operationId: 'remove', op: 'workitem.label.remove' } as const;
  expect(matches(add, response(add.op, ref, { workitem: pr, labels: ['other', 'queued'] }))).toBe(
    true
  );
  expect(matches(add, response(add.op, ref, { workitem: pr, labels: ['other'] }))).toBe(false);
  expect(matches(add, response(add.op, ref, { workitem: item, labels: ['queued'] }))).toBe(false);
  expect(
    matches(
      add,
      response(add.op, ref, { workitem: { ...pr, ref: { ...ref, number: 4 } }, labels: ['queued'] })
    )
  ).toBe(false);
  expect(matches(remove, response(remove.op, ref, { workitem: pr, labels: ['other'] }))).toBe(true);
  expect(matches(remove, response(remove.op, ref, { workitem: pr, labels: ['queued'] }))).toBe(
    false
  );
});

test('failure evidence must name the requested item kind', () => {
  const failed = (op: string, workitem: object): ForgeResponse =>
    forgeResponseSchema.parse({
      operationId: 'failed',
      ok: false,
      error: { kind: 'invalid_response', message: 'no' },
      mutation: { op, target: ref, outcome: 'verification_failed', leaveBehind: 'x', workitem },
    });
  const add = {
    operationId: 'failed',
    op: 'workitem.label.add',
    subject: { kind: 'pr', ref },
    name: 'queued',
  } satisfies ForgeRequest;
  const set = {
    operationId: 'failed',
    op: 'workitem.labels.set',
    ref,
    labels: [],
  } satisfies ForgeRequest;
  expect(matches(add, failed(add.op, { ...item, kind: 'pr' }))).toBe(true);
  expect(matches(add, failed(add.op, item))).toBe(false);
  expect(matches(set, failed(set.op, item))).toBe(true);
  expect(matches(set, failed(set.op, { ...item, kind: 'pr' }))).toBe(false);
});

test('a label listing proves its repository, label and open state', () => {
  const request = {
    operationId: 'list',
    op: 'workitem.list',
    repo,
    label: 'queued',
  } satisfies ForgeRequest;
  const listed = (value: object): ForgeResponse =>
    forgeResponseSchema.parse({
      operationId: 'list',
      ok: true,
      result: { op: request.op, value: { repo, label: request.label, items: [item], ...value } },
    });
  expect(matches(request, listed({}))).toBe(true);
  expect(matches(request, listed({ items: [] }))).toBe(true);
  for (const wrong of [
    { label: 'other' },
    { repo: { ...repo, path: 'other/repo' } },
    { items: [{ ...item, state: 'closed' }] },
    { items: [{ ...item, ref: { ...ref, repo: { ...repo, path: 'other/repo' } } }] },
  ])
    expect(matches(request, listed(wrong))).toBe(false);
});

test('a label-added read proves the item and label it was asked about', () => {
  const subject = { kind: 'issue' as const, ref };
  const request = {
    operationId: 'added',
    op: 'workitem.label.added',
    subject,
    name: 'queued',
  } satisfies ForgeRequest;
  const answered = (value: object): ForgeResponse =>
    forgeResponseSchema.parse({
      operationId: 'added',
      ok: true,
      result: {
        op: request.op,
        value: {
          subject,
          name: request.name,
          added: { id: '9', at: '2026-11-23T10:00:00Z', actor: null },
          ...value,
        },
      },
    });
  expect(matches(request, answered({}))).toBe(true);
  expect(matches(request, answered({ added: null }))).toBe(true);
  for (const wrong of [
    { name: 'other' },
    { subject: { kind: 'pr', ref } },
    { subject: { kind: 'issue', ref: { ...ref, number: ref.number + 1 } } },
  ])
    expect(matches(request, answered(wrong))).toBe(false);
});

test('an opened-issue listing proves its repository, cutoff and open issues', () => {
  const request = {
    operationId: 'opened',
    op: 'workitem.opened',
    repo,
    since: '2026-11-23T10:00:00Z',
  } satisfies ForgeRequest;
  const issue = {
    ref,
    kind: 'issue',
    url: 'https://github.com/owner/repo/issues/7',
    state: 'open',
    createdAt: '2026-11-23T10:00:00Z',
  };
  const answered = (value: object): ForgeResponse =>
    forgeResponseSchema.parse({
      operationId: 'opened',
      ok: true,
      result: { op: request.op, value: { repo, since: request.since, items: [issue], ...value } },
    });
  expect(matches(request, answered({}))).toBe(true);
  for (const wrong of [
    { since: '2026-11-22T10:00:00Z' },
    { items: [{ ...issue, createdAt: '2026-11-23T09:59:59Z' }] },
    { items: [{ ...issue, state: 'closed' }] },
    { items: [{ ...issue, ref: { ...ref, repo: { ...repo, path: 'other/repo' } } }] },
  ])
    expect(matches(request, answered(wrong))).toBe(false);
  // A pull request is not an issue, so it cannot be in the answer at all.
  expect(() => answered({ items: [{ ...issue, kind: 'pr' }] })).toThrow();
});

test('item and pull request views accept an author and still parse without one', () => {
  const author = { host: repo.host, id: '1', login: 'octo' };
  const pr = {
    schemaVersion: 1,
    ...ref,
    url: 'https://forge.example/group/team/repo/pull/3',
    head: 'feature',
    base: 'dev',
    is_draft: false,
    state: 'open',
    head_repo: repo,
    head_revision: 'head',
    base_revision: 'base',
    maintainer_can_modify: null,
  };
  for (const extra of [{}, { author }, { author: null }]) {
    expect(
      forgeResponseSchema.safeParse({
        operationId: 'view',
        ok: true,
        result: { op: 'workitem.view', value: { ...item, title: '', body: '', ...extra } },
      }).success
    ).toBe(true);
    expect(
      forgeResponseSchema.safeParse({
        operationId: 'view',
        ok: true,
        result: { op: 'pr.view', value: { pr, title: '', body: '', ...extra } },
      }).success
    ).toBe(true);
  }
});

test('pull request timestamps and merge commit must agree with its state, and a view may omit them', () => {
  const pr = {
    schemaVersion: 1,
    ...ref,
    url: 'https://forge.example/group/team/repo/pull/3',
    head: 'feature',
    base: 'dev',
    is_draft: false,
    head_repo: repo,
    head_revision: 'head',
    base_revision: 'base',
    maintainer_can_modify: null,
  };
  const created = '2026-11-01T09:00:00Z';
  const later = '2026-11-02T09:00:00Z';
  const parses = (state: string, timestamps?: object, mergeCommit?: string | null): boolean =>
    forgeResponseSchema.safeParse({
      operationId: 'view',
      ok: true,
      result: {
        op: 'pr.view',
        value: {
          pr: { ...pr, state },
          title: '',
          body: '',
          timestamps,
          ...(mergeCommit === undefined ? {} : { merge_commit: mergeCommit }),
        },
      },
    }).success;
  expect(parses('open')).toBe(true);
  expect(parses('open', { created_at: created, merged_at: null, closed_at: null })).toBe(true);
  expect(parses('merged', { created_at: created, merged_at: later, closed_at: later })).toBe(true);
  expect(parses('closed', { created_at: created, merged_at: null, closed_at: later })).toBe(true);
  // A resolved pull request with no resolution time would read as one that never resolved.
  expect(parses('merged', { created_at: created, merged_at: null, closed_at: later })).toBe(false);
  expect(parses('closed', { created_at: created, merged_at: null, closed_at: null })).toBe(false);
  expect(parses('open', { created_at: created, merged_at: null, closed_at: later })).toBe(false);
  // Only a merged pull request has a merge commit; a plugin released before the field omits it.
  expect(parses('merged', undefined, 'a'.repeat(40))).toBe(true);
  expect(parses('merged', undefined, null)).toBe(true);
  expect(parses('open', undefined, null)).toBe(true);
  expect(parses('open', undefined, 'a'.repeat(40))).toBe(false);
});

test('close proof verifies the issue, its closed state and the requested reason', () => {
  const close = {
    operationId: 'close',
    op: 'workitem.close',
    ref,
    reason: 'duplicate',
  } satisfies ForgeRequest;
  const closed = { ...item, state: 'closed' } as const;
  expect(matches(close, response(close.op, ref, { workitem: closed, reason: 'duplicate' }))).toBe(
    true
  );
  for (const wrong of [
    { workitem: item, reason: 'duplicate' },
    { workitem: closed, reason: 'completed' },
    { workitem: { ...closed, ref: { ...ref, number: 4 } }, reason: 'duplicate' },
  ])
    expect(matches(close, response(close.op, ref, wrong))).toBe(false);
});

test('assignee proof verifies the issue and the one login, compared case-insensitively', () => {
  const add = {
    operationId: 'assign',
    op: 'workitem.assignee.add',
    ref,
    login: 'Octo',
  } satisfies ForgeRequest;
  const remove = { ...add, operationId: 'unassign', op: 'workitem.assignee.remove' } as const;
  const result = (op: string, assignees: string[], workitem: object = item) =>
    response(op, ref, { workitem, assignees });
  expect(matches(add, result(add.op, ['other', 'octo']))).toBe(true);
  expect(matches(add, result(add.op, ['other']))).toBe(false);
  expect(matches(add, result(add.op, ['octo'], { ...item, ref: { ...ref, number: 4 } }))).toBe(
    false
  );
  expect(matches(remove, result(remove.op, ['other']))).toBe(true);
  expect(matches(remove, result(remove.op, ['other', 'OCTO']))).toBe(false);
});

test('the acting account answers on the requested repository and host', () => {
  const request = { operationId: 'self', op: 'actor.self', repo } satisfies ForgeRequest;
  const self = { host: repo.host, id: '7', login: 'octo', type: 'user' };
  expect(matches(request, read('actor.self', { repo, actor: self }))).toBe(true);
  expect(
    matches(request, read('actor.self', { repo, actor: { ...self, host: 'other.example' } }))
  ).toBe(false);
  expect(
    matches(request, read('actor.self', { repo: { ...repo, path: 'a/b' }, actor: self }))
  ).toBe(false);
});

const read = (op: string, value: object): ForgeResponse =>
  forgeResponseSchema.parse({ operationId: 'read', ok: true, result: { op, value } });

test('assignee and acting-account audits record identity, never an issue title', () => {
  const audit = (operation: string, result: ForgeResponse) =>
    forgeOperationAuditSchema.parse({
      operationId: 'audit',
      operation,
      target: repo,
      plugin: null,
      result: forgeAuditResponse(result),
      retries: 0,
      durationMs: 1,
    });
  const self = { host: repo.host, id: '7', login: 'octo', type: 'user' };
  expect(audit('actor.self', read('actor.self', { repo, actor: self })).result).toMatchObject({
    ok: true,
    result: { value: { repo, actor: self } },
  });
  const assigned = response('workitem.assignee.add', ref, {
    workitem: { ...item, title: 'sentinel title' },
    assignees: ['octo'],
    title: 'sentinel title',
  });
  expect(JSON.stringify(audit('workitem.assignee.add', assigned))).not.toContain('sentinel');
});

test('a search answers its repository, words, kind, state and limit', () => {
  const request = {
    operationId: 'read',
    op: 'workitem.search',
    repo,
    text: 'retry backoff',
    kind: 'issue',
    limit: 2,
  } satisfies ForgeRequest;
  const found = { ...item, title: 'secret title', updatedAt: '2026-11-01T10:00:00Z' };
  const searched = (value: object): ForgeResponse =>
    read(request.op, { repo, text: request.text, items: [found], truncated: false, ...value });
  expect(matches(request, searched({}))).toBe(true);
  expect(matches(request, searched({ items: [], truncated: true }))).toBe(true);
  expect(
    matches({ ...request, state: 'any' }, searched({ items: [{ ...found, state: 'closed' }] }))
  ).toBe(true);
  for (const wrong of [
    { text: 'other words' },
    { repo: { ...repo, path: 'other/repo' } },
    { items: [{ ...found, kind: 'pr' }] },
    // With no state asked for, the search is of open items.
    { items: [{ ...found, state: 'closed' }] },
    { items: [{ ...found, ref: { ...ref, repo: { ...repo, path: 'other/repo' } } }] },
    { items: [found, found, found] },
  ])
    expect(matches(request, searched(wrong))).toBe(false);
  expect(forgeRequestSchema.safeParse({ ...request, limit: 101 }).success).toBe(false);
  expect(forgeRequestSchema.safeParse({ ...request, text: '  ' }).success).toBe(false);

  const audit = JSON.stringify(forgeAuditResponse(searched({})));
  for (const authored of [request.text, found.title]) {
    expect(audit).not.toContain(authored);
    expect(audit).toContain(contentDigest(authored));
  }
});

test('a check log answers its unit within the size asked for, or says the unit has none', () => {
  const unit = { kind: 'check', id: '71', name: 'test (linux)' } as const;
  const request = {
    operationId: 'read',
    op: 'checks.logs',
    repo,
    unit,
    maxBytes: 16,
  } satisfies ForgeRequest;
  const logged = (log: object, value: object = {}): ForgeResponse =>
    read(request.op, { repo, unit, log, ...value });
  const text = { kind: 'text', text: 'secret log tail', truncated: true, totalBytes: 900 };
  expect(matches(request, logged(text))).toBe(true);
  expect(matches(request, logged({ kind: 'none', reason: 'unit_has_no_log' }))).toBe(true);
  for (const wrong of [
    logged({ ...text, text: 'a log longer than asked' }),
    logged(text, { unit: { ...unit, id: '72' } }),
    logged(text, { unit: { ...unit, kind: 'commit_status' } }),
    logged(text, { repo: { ...repo, path: 'other/repo' } }),
  ])
    expect(matches(request, wrong)).toBe(false);
  expect(forgeRequestSchema.safeParse({ ...request, maxBytes: 1024 * 1024 + 1 }).success).toBe(
    false
  );

  const audit = forgeAuditResponse(logged(text));
  expect(JSON.stringify(audit)).not.toContain(text.text);
  expect(audit).toMatchObject({
    result: {
      value: {
        unit,
        log: {
          kind: 'text',
          truncated: true,
          totalBytes: 900,
          content: { digest: contentDigest(text.text), bytes: 15 },
        },
      },
    },
  });
  expect(forgeAuditResponse(logged({ kind: 'none', reason: 'log_unavailable' }))).toMatchObject({
    result: { value: { log: { kind: 'none', reason: 'log_unavailable' } } },
  });
});

test('an overview answers its repository, window and limit with open items of each kind', () => {
  const request = {
    operationId: 'read',
    op: 'repo.overview',
    repo,
    since: '2026-11-20T00:00:00Z',
    limit: 1,
  } satisfies ForgeRequest;
  const issue = { ...item, title: 'sentinel title', updatedAt: '2026-11-21T10:00:00Z' };
  const pr = { ...issue, kind: 'pr', url: 'https://forge.example/group/team/repo/pulls/3' };
  const overview = (value: object): ForgeResponse =>
    read(request.op, {
      repo,
      since: request.since,
      url: 'https://forge.example/group/team/repo',
      name: 'group/team/repo',
      description: 'sentinel description',
      stats: { issues_open: { count: 0, url: 'https://forge.example/group/team/repo/issues' } },
      pull_requests: [pr],
      issues: [issue],
      ...value,
    });
  expect(matches(request, overview({}))).toBe(true);
  expect(matches(request, overview({ pull_requests: undefined, issues: undefined }))).toBe(true);
  // A plugin may send a time without its seconds.
  const minute = { ...issue, updatedAt: '2026-11-21T10:00Z' };
  expect(matches(request, overview({ issues: [minute] }))).toBe(true);
  for (const wrong of [
    overview({ repo: { ...repo, path: 'other/repo' } }),
    overview({ since: '2026-11-19T00:00:00Z' }),
    overview({ issues: [issue, issue] }),
    overview({ issues: [{ ...issue, state: 'closed' }] }),
    overview({ issues: [pr] }),
    overview({
      pull_requests: [{ ...pr, ref: { ...ref, repo: { ...repo, path: 'other/repo' } } }],
    }),
  ])
    expect(matches(request, wrong)).toBe(false);

  const audit = forgeAuditResponse(overview({}));
  expect(JSON.stringify(audit)).not.toContain('sentinel');
  expect(audit).toMatchObject({
    result: {
      value: {
        description: { digest: contentDigest('sentinel description') },
        issues: [{ ref, content: { digest: contentDigest('sentinel title') } }],
        stats: { issues_open: { count: 0 } },
      },
    },
  });
  expect(forgeAuditResponse(overview({ description: null }))).toMatchObject({
    result: { value: { description: null } },
  });
});
