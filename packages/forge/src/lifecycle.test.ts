import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { RATE_LIMIT_BACKOFF_MS } from '@archon/paths/rate-limit-backoff';
import { discoverPlugins } from './discovery';
import { checkForgeAccess, dispatchForge } from './dispatch';
import {
  ATTACHMENT_MAX_BYTES,
  contentDigest,
  forgeAuditResponse,
  forgeRequestSchema,
  mutationTarget,
  type ForgeRequest,
  type ForgeResponse,
} from './operations';

const fixture = join(import.meta.dir, 'fixtures', 'mutation-plugin.ts');
const ref = { repo: { host: 'forge.example', path: 'a/b' }, number: 42 };
const edit = {
  operationId: 'edit-1',
  op: 'pr.edit',
  ref,
  headRevision: 'headsha',
  title: 'the authored title',
  body: 'the authored body',
} satisfies ForgeRequest;
const create = {
  operationId: 'create-1',
  op: 'pr.create',
  repo: ref.repo,
  headRepo: ref.repo,
  head: 'feature',
  headRevision: 'headsha',
  base: 'dev',
  title: 'A title',
  body: 'A body',
  draft: true,
} satisfies ForgeRequest;
const draft = { operationId: 'draft-1', op: 'pr.draft', ref } satisfies ForgeRequest;
const ready = { operationId: 'ready-1', op: 'pr.ready', ref } satisfies ForgeRequest;
const close = { operationId: 'close-1', op: 'pr.close', ref } satisfies ForgeRequest;
const marker = '<!-- archon-review-report -->';
const upsert = {
  operationId: 'comment-1',
  op: 'comment.upsert',
  ref,
  marker,
  body: `${marker}\nRound 1`,
} satisfies ForgeRequest;

async function dispatch(
  request: ForgeRequest,
  mode = 'ok',
  timeoutMs?: number
): Promise<Awaited<ReturnType<typeof dispatchForge>>> {
  const discovery = await discoverPlugins({
    config: {
      plugins: [{ plugin: 'mutator', command: process.execPath, args: [fixture, '--mode', mode] }],
      scanPath: false,
    },
  });
  return dispatchForge(request, { discovery, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
}

describe('a create that names its labels', () => {
  const labelled = {
    operationId: 'create-labels',
    op: 'workitem.create',
    repo: ref.repo,
    title: 'A title',
    body: `${marker}\nA body`,
    marker,
    labels: ['ready', 'engine'],
  } satisfies ForgeRequest;

  test('is answered with them, and an answer that lacks any is not believed', async () => {
    // Another writer's label on the item does not make the answer wrong.
    const applied = await dispatch(labelled);
    expect(applied.response).toMatchObject({
      ok: true,
      result: {
        op: 'workitem.create',
        value: { outcome: 'applied', labels: ['ready', 'engine', 'triaged'] },
      },
    });
    // A recovered item is held to the same answer: `applied` means the item carries them.
    for (const mode of ['drop-labels', 'first-label', 'recovery-unlabelled']) {
      const dropped = await dispatch(labelled, mode);
      expect(dropped.response).toMatchObject({
        ok: false,
        error: { kind: 'invalid_response', message: expect.stringContaining('`labels`') },
        mutation: { op: 'workitem.create', outcome: 'outcome_unknown' },
      });
    }
  });

  test('recovers an item it created before that carries them', async () => {
    const recovered = await dispatch(labelled, 'recovery');
    expect(recovered.response).toMatchObject({
      ok: true,
      result: { value: { changed: false, labels: ['ready', 'engine', 'triaged'] } },
    });
  });
});

describe('mutation evidence at the dispatch boundary', () => {
  test('accepts an applied result that answers the request', async () => {
    const result = await dispatch(edit);
    expect(result.response).toMatchObject({
      ok: true,
      result: {
        op: 'pr.edit',
        value: {
          outcome: 'applied',
          titleDigest: contentDigest(edit.title),
          bodyDigest: contentDigest(edit.body),
        },
      },
    });
    expect(result.audit).toMatchObject({ operation: 'pr.edit', target: ref });
    expect(JSON.stringify(result.audit)).not.toContain(edit.title);
  });

  test('refuses an applied result naming a different pull request, without claiming a refusal', async () => {
    const result = await dispatch(edit, 'wrong-target');
    expect(result.response).toMatchObject({
      ok: false,
      error: { kind: 'invalid_response' },
      // The plugin ran, so what it did to the pull request is not knowable here.
      mutation: { op: 'pr.edit', target: ref, outcome: 'outcome_unknown' },
    });
  });

  // Verification is not pr.edit's alone: a plugin's answer to a create, a
  // ready/draft flip, a close or a comment upsert is the only claim dispatch has that the write
  // did what it was asked, so each op's branch is exercised both ways.
  test.each([
    ['pr.create', create],
    ['pr.ready', ready],
    ['pr.draft', draft],
    ['pr.close', close],
    ['comment.upsert', upsert],
  ] as const)('accepts a %s result that answers the request', async (op, request) => {
    const result = await dispatch(request);
    expect(result.response).toMatchObject({
      ok: true,
      result: { op, value: { outcome: 'applied' } },
    });
  });

  test.each([
    ['pr.create', 'a revision it was not asked for', create],
    ['pr.ready', 'a pull request still in draft', ready],
    ['pr.draft', 'a pull request still ready', draft],
    ['pr.close', 'a pull request still open', close],
    ['comment.upsert', 'a comment that is not its marked one', upsert],
  ] as const)('refuses a %s result naming %s', async (op, _label, request) => {
    const result = await dispatch(request, 'mismatch');
    expect(result.response).toMatchObject({
      ok: false,
      error: { kind: 'invalid_response' },
      mutation: { op, outcome: 'outcome_unknown' },
    });
  });

  test('accepts a result echoing the repository in the case the forge registered', async () => {
    const result = await dispatch(create, 'registered-case');
    expect(result.response).toMatchObject({
      ok: true,
      result: { op: 'pr.create', value: { outcome: 'applied' } },
    });
  });

  test('a failure with no mutation evidence is unknown, never a refusal', async () => {
    const result = await dispatch(edit, 'no-evidence');
    expect(result.response).toMatchObject({
      ok: false,
      error: { kind: 'invalid_response' },
      mutation: { op: 'pr.edit', outcome: 'outcome_unknown' },
    });
  });

  test("preserves the plugin's own refusal", async () => {
    const result = await dispatch(edit, 'refused');
    expect(result.response).toMatchObject({
      ok: false,
      error: {
        kind: 'conflict',
        message: 'the forge said no (pr.edit on forge.example/a/b#42)',
      },
      mutation: { op: 'pr.edit', target: ref, outcome: 'refused' },
    });
  });

  test('a plugin that never answers leaves the outcome unknown', async () => {
    const result = await dispatch(edit, 'hang', 200);
    expect(result.response).toMatchObject({
      ok: false,
      error: { kind: 'timeout' },
      mutation: { op: 'pr.edit', outcome: 'outcome_unknown' },
    });
  });

  test('a mutation that never reached a plugin is refused, not unknown', async () => {
    // An empty discovery that never scans the developer's own plugin directory.
    const discovery = await discoverPlugins({
      config: { scanPath: false },
    });
    const result = await dispatchForge(edit, { discovery });
    expect(result.response).toMatchObject({
      ok: false,
      error: { kind: 'no_plugin_for_host' },
      mutation: { op: 'pr.edit', target: ref, outcome: 'refused' },
    });
  });

  test('a read failure carries no mutation evidence at all', async () => {
    const result = await dispatchForge(
      { operationId: 'view-1', op: 'pr.view', selector: { kind: 'number', ref } },
      {
        discovery: await discoverPlugins({ config: { scanPath: false } }),
      }
    );
    expect(result.response.ok).toBe(false);
    expect(result.response).not.toHaveProperty('mutation');
  });
});

test('the audit record keeps a digest of authored content, never the content', async () => {
  const result = await dispatch(
    { operationId: 'view-1', op: 'pr.view', selector: { kind: 'number', ref } },
    'view-content'
  );
  const serialized = JSON.stringify(result.audit);
  expect(serialized).not.toContain('A secret title');
  expect(serialized).not.toContain('A secret body');
  expect(result.audit.result).toMatchObject({
    ok: true,
    result: {
      op: 'pr.view',
      value: {
        content: {
          digest: contentDigest(JSON.stringify({ title: 'A secret title', body: 'A secret body' })),
          bytes: Buffer.byteLength(
            JSON.stringify({ title: 'A secret title', body: 'A secret body' })
          ),
        },
      },
    },
  });
});

test('a head selector accepts only an open pull request', async () => {
  const byHead = {
    operationId: 'head-1',
    op: 'pr.view',
    selector: { kind: 'head', repo: ref.repo, headRepo: ref.repo, head: 'feature' },
  } satisfies ForgeRequest;
  expect((await dispatch(byHead, 'view-content')).response).toMatchObject({ ok: true });
  // A branch closed long ago must not answer for the pull request this head has now.
  expect((await dispatch(byHead, 'closed')).response).toMatchObject({
    ok: false,
    error: { kind: 'invalid_response' },
  });
});

test('a head selector for any state accepts a closed pull request from a plugin that declares it', async () => {
  const anyState = {
    operationId: 'head-any',
    op: 'pr.view',
    selector: { kind: 'head', repo: ref.repo, headRepo: ref.repo, head: 'feature', state: 'any' },
  } satisfies ForgeRequest;
  expect((await dispatch(anyState, 'closed')).response).toMatchObject({
    ok: true,
    result: { value: { pr: { state: 'closed' } } },
  });
  // A plugin that does not declare it would answer for the open pull request only.
  expect((await dispatch(anyState, 'no-field-capabilities')).response).toMatchObject({
    ok: false,
    error: { kind: 'unsupported_op' },
  });
});

test('a head selector without a head repository is asked only of a plugin that declares it', async () => {
  const anywhere = {
    operationId: 'head-anywhere',
    op: 'pr.view',
    selector: { kind: 'head', repo: ref.repo, head: 'feature' },
  } satisfies ForgeRequest;
  expect((await dispatch(anywhere, 'view-content')).response).toMatchObject({ ok: true });
  // A plugin that does not declare it requires the field.
  expect((await dispatch(anywhere, 'no-field-capabilities')).response).toMatchObject({
    ok: false,
    error: { kind: 'unsupported_op' },
  });
});

test('pr.of-commit takes a full commit id only', () => {
  const asks = (commit: string): boolean =>
    forgeRequestSchema.safeParse({ operationId: 'c', op: 'pr.of-commit', repo: ref.repo, commit })
      .success;
  expect(['a'.repeat(40), 'a'.repeat(64)].map(asks)).toEqual([true, true]);
  expect(['main', 'a'.repeat(7), 'a'.repeat(41)].map(asks)).toEqual([false, false, false]);
});

test('checks of a branch since a commit are asked only of a plugin that declares them', async () => {
  const since = {
    operationId: 'since',
    op: 'checks.commit',
    repo: ref.repo,
    at: { kind: 'branch', name: 'dev', sinceCommit: 'red' },
  } satisfies ForgeRequest;
  expect((await dispatch(since)).response).toMatchObject({ ok: true });
  // A plugin that does not declare it would answer for the head.
  expect((await dispatch(since, 'no-field-capabilities')).response).toMatchObject({
    ok: false,
    error: { kind: 'unsupported_op' },
  });
  const { sinceCommit: _since, ...head } = since.at;
  expect((await dispatch({ ...since, at: head }, 'no-field-capabilities')).response).toMatchObject({
    ok: true,
  });
  // Names to decide by mean nothing without the commit to look back to.
  expect(
    forgeRequestSchema.safeParse({ ...since, at: { ...head, checks: ['test'] } }).success
  ).toBe(false);
});

test('a pull request that a head selector did not find audits as an absence', () => {
  const response: ForgeResponse = {
    operationId: 'none',
    ok: true,
    result: { op: 'pr.view', value: null },
  };
  expect(forgeAuditResponse(response)).toEqual({
    operationId: 'none',
    ok: true,
    result: { op: 'pr.view', value: null },
  });
});

const issueCreate = {
  operationId: 'issue',
  op: 'workitem.create',
  repo: ref.repo,
  title: 'secret title',
  body: `${marker}\nsecret body`,
  marker,
} satisfies ForgeRequest;
const labelsSet = {
  operationId: 'labels',
  op: 'workitem.labels.set',
  ref,
  labels: ['a', 'b'],
} satisfies ForgeRequest;
const labelEnsure = {
  operationId: 'ensure',
  op: 'repo.label.ensure',
  repo: ref.repo,
  name: 'name',
  color: 'abcdef',
  description: 'secret description',
} satisfies ForgeRequest;
const labelAdd = {
  operationId: 'label-add',
  op: 'workitem.label.add',
  subject: { kind: 'pr', ref },
  name: 'queued',
} satisfies ForgeRequest;
const labelRemove = {
  operationId: 'label-remove',
  op: 'workitem.label.remove',
  subject: { kind: 'issue', ref },
  name: 'queued',
} satisfies ForgeRequest;
const issueComment = {
  operationId: 'issue-comment',
  op: 'workitem.comment.upsert',
  subject: { kind: 'issue', ref },
  marker,
  body: `${marker}\nsecret body`,
} satisfies ForgeRequest;
const issueClose = {
  operationId: 'close',
  op: 'workitem.close',
  ref,
  reason: 'duplicate',
} satisfies ForgeRequest;
test.each([issueCreate, labelsSet, labelEnsure, labelAdd, labelRemove, issueComment, issueClose])(
  'new mutation dispatch verifies proof and preserves unknown failures: $op',
  async request => {
    const result = await dispatch(request);
    expect(result.response).toMatchObject({
      ok: true,
      result: { op: request.op, value: { outcome: 'applied' } },
    });
    expect(result.audit.target).toEqual(mutationTarget(request));
    for (const mode of ['mismatch', 'no-evidence'])
      expect((await dispatch(request, mode)).response).toMatchObject({
        ok: false,
        mutation: { outcome: 'outcome_unknown' },
      });
    expect((await dispatch(request, 'refused')).response).toMatchObject({
      ok: false,
      mutation: { outcome: 'refused' },
    });
    const audit = JSON.stringify(result.audit);
    for (const secret of ['secret title', 'secret body', 'secret description', marker])
      expect(audit).not.toContain(secret);
  }
);
test.each([labelAdd, labelRemove, issueComment])(
  'a subject result must name the requested item kind: $op',
  async request => {
    expect((await dispatch(request, 'wrong-kind')).response).toMatchObject({
      ok: false,
      mutation: { outcome: 'outcome_unknown', target: ref },
    });
  }
);

test('a label listing must answer with open items of the requested repository', async () => {
  const list = {
    operationId: 'list',
    op: 'workitem.list',
    repo: ref.repo,
    label: 'queued',
  } satisfies ForgeRequest;
  const result = await dispatch(list);
  expect(result.response).toMatchObject({
    ok: true,
    result: {
      op: 'workitem.list',
      value: { label: 'queued', items: [{ kind: 'issue' }, { kind: 'pr' }] },
    },
  });
  expect(result.audit.target).toEqual(ref.repo);
  expect(JSON.stringify(result.audit.result)).toBe(JSON.stringify(result.response));
  const closed = await dispatch(list, 'mismatch');
  expect(closed.response).toMatchObject({ ok: false, error: { kind: 'invalid_response' } });
  expect(closed.response).not.toHaveProperty('mutation');
});

test('dispatch permits recovery of closed marked issues with edited content', async () => {
  expect((await dispatch(issueCreate, 'recovery')).response).toMatchObject({
    ok: true,
    result: { value: { changed: false, workitem: { state: 'closed' } } },
  });
});

const merge = {
  operationId: 'merge',
  op: 'pr.merge',
  ref,
  method: 'squash',
  conditions: { head: 'headsha' },
} satisfies ForgeRequest;
const rerun = {
  operationId: 'rerun',
  op: 'checks.rerun',
  ref,
  revision: 'headsha',
  units: [
    { unit: { kind: 'check', id: 'check-id', name: 'check' }, rerun: { id: 'run-id', attempt: 2 } },
  ],
} satisfies ForgeRequest;

test('merges and reruns require complete applied evidence at dispatch', async () => {
  for (const request of [merge, rerun]) {
    expect((await dispatch(request)).response.ok).toBe(true);
    expect((await dispatch(request, 'mismatch')).response).toMatchObject({
      ok: false,
      mutation: { outcome: 'outcome_unknown' },
    });
    const timeout = await dispatch(request, 'hang', 100);
    expect(timeout.response).toMatchObject({ ok: false, mutation: { outcome: 'outcome_unknown' } });
    if (!timeout.response.ok)
      expect(timeout.response.mutation).toMatchObject(
        request.op === 'pr.merge'
          ? { merge: { method: merge.method, conditions: merge.conditions } }
          : { rerun: { revision: rerun.revision, requested: rerun.units } }
      );
  }
});

test('unsupported merge conditions do not launch the operation', async () => {
  const discovery = await discoverPlugins({
    config: {
      plugins: [{ plugin: 'mutator', command: process.execPath, args: [fixture] }],
      scanPath: false,
    },
  });
  // If dispatch launches this missing executable, the response is a process failure.
  for (const plugin of discovery.byHost.values()) plugin.command = '/missing-operation-executable';
  for (const conditions of [
    { head: 'headsha', base: 'base' },
    { head: 'headsha', tree: 'tree' },
  ]) {
    const result = await dispatchForge({ ...merge, conditions }, { discovery });
    expect(result.response).toMatchObject({
      ok: false,
      error: { kind: 'unsupported_op' },
      mutation: { outcome: 'refused' },
    });
  }
  expect((await dispatch(merge, 'no-conditions')).response).toMatchObject({
    ok: false,
    error: { kind: 'unsupported_op' },
    mutation: { outcome: 'refused' },
  });
});

test('review bodies reach callers and only their digests reach the audit', async () => {
  const result = await dispatch({ operationId: 'reviews', op: 'pr.reviews', ref });
  expect(JSON.stringify(result.response)).toContain('private review body');
  expect(JSON.stringify(result.audit)).not.toContain('private review body');
  expect(JSON.stringify(result.audit)).toContain(contentDigest('private review body'));
});

test.each(['wrong-method', 'wrong-condition', 'unenforced'])(
  'merge results cannot overstate enforcement or change the request: %s',
  async mode => {
    expect((await dispatch(merge, mode)).response).toMatchObject({
      ok: false,
      error: { kind: 'invalid_response' },
      mutation: { outcome: 'outcome_unknown' },
    });
  }
);

test('a partial rerun result cannot certify complete success', async () => {
  const request = {
    ...rerun,
    units: [
      ...rerun.units,
      { ...rerun.units[0], unit: { ...rerun.units[0].unit, id: 'another-check' } },
    ],
  };
  expect((await dispatch(request, 'subset')).response).toMatchObject({
    ok: false,
    error: { kind: 'invalid_response' },
    mutation: { outcome: 'outcome_unknown' },
  });
});

test('a pull request edit names its head and a title, a body or both', () => {
  const accepts = (request: object): boolean => forgeRequestSchema.safeParse(request).success;
  const { title, body, headRevision, ...bare } = edit;
  expect(accepts({ ...bare, headRevision, title })).toBe(true);
  // An empty body clears the description; a pull request always has a title.
  expect(accepts({ ...bare, headRevision, body: '' })).toBe(true);
  expect(accepts({ ...bare, headRevision, title: '' })).toBe(false);
  expect(accepts({ ...bare, headRevision })).toBe(false);
  expect(accepts({ ...bare, title, body })).toBe(false);
});

test('a plugin without pull request edits fails the check before a run, by name', async () => {
  const discovery = await discoverPlugins({
    config: {
      plugins: [{ plugin: 'mutator', command: process.execPath, args: [fixture] }],
      scanPath: false,
    },
  });
  for (const plugin of discovery.byHost.values())
    plugin.metadata.capabilities = plugin.metadata.capabilities.filter(op => op !== 'pr.edit');
  expect(
    await checkForgeAccess(
      { host: 'forge.example', operations: ['pr.create', 'pr.edit'] },
      { discovery, env: {} }
    )
  ).toMatchObject({
    ok: false,
    error: { kind: 'unsupported_op' },
    unsupported: ['pr.edit'],
  });
});

test('a plugin without draft conversion refuses without executing the operation', async () => {
  const discovery = await discoverPlugins({
    config: {
      plugins: [{ plugin: 'mutator', command: process.execPath, args: [fixture] }],
      scanPath: false,
    },
  });
  for (const plugin of discovery.byHost.values()) {
    plugin.metadata.capabilities = plugin.metadata.capabilities.filter(op => op !== 'pr.draft');
    plugin.command = '/missing-operation-executable';
  }
  expect((await dispatchForge(draft, { discovery })).response).toMatchObject({
    ok: false,
    error: { kind: 'unsupported_op' },
    mutation: { op: 'pr.draft', outcome: 'refused' },
  });
});

test('a plugin without review submission refuses it by name without running', async () => {
  const discovery = await discoverPlugins({
    config: {
      plugins: [{ plugin: 'mutator', command: process.execPath, args: [fixture] }],
      scanPath: false,
    },
  });
  for (const plugin of discovery.byHost.values()) {
    plugin.metadata.capabilities = plugin.metadata.capabilities.filter(
      op => op !== 'pr.review.submit'
    );
    plugin.command = '/missing-operation-executable';
  }
  const review = {
    operationId: 'review-1',
    op: 'pr.review.submit',
    ref,
    commit: 'a'.repeat(40),
    key: 'run-1',
    summary: 'A summary.',
    comments: [],
  } satisfies ForgeRequest;
  expect((await dispatchForge(review, { discovery })).response).toMatchObject({
    ok: false,
    error: { kind: 'unsupported_op' },
    mutation: { op: 'pr.review.submit', outcome: 'refused' },
  });
});

test('an attachment is an image of the allowed types, from 1 byte up to the size limit', () => {
  const put = (contentType: string, bytes: number) =>
    forgeRequestSchema.safeParse({
      operationId: 'attach-1',
      op: 'attachment.put',
      repo: ref.repo,
      contentType,
      content: Buffer.alloc(bytes, 1).toString('base64'),
    }).success;
  expect(put('image/png', ATTACHMENT_MAX_BYTES)).toBe(true);
  expect(put('image/png', ATTACHMENT_MAX_BYTES + 1)).toBe(false);
  expect(put('image/png', 0)).toBe(false);
  expect(put('image/svg+xml', 1)).toBe(false);
  expect(
    forgeRequestSchema.safeParse({
      operationId: 'attach-1',
      op: 'attachment.put',
      repo: ref.repo,
      contentType: 'image/png',
      content: 'not base64!',
    }).success
  ).toBe(false);
});

test('draft conversion accepts unchanged evidence and rejects a non-open read-back', async () => {
  expect((await dispatch(draft, 'unchanged')).response).toMatchObject({
    ok: true,
    result: { op: 'pr.draft', value: { changed: false, pr: { is_draft: true } } },
  });
  expect((await dispatch(draft, 'not-open')).response).toMatchObject({
    ok: false,
    error: { kind: 'invalid_response' },
    mutation: { outcome: 'outcome_unknown' },
  });
});

describe('review threads and issue bodies', () => {
  const reply = {
    operationId: 'reply-1',
    op: 'pr.thread.reply',
    ref,
    thread: 'thread-1',
    body: 'Fixed in abc123.',
  } satisfies ForgeRequest;
  const resolve = {
    operationId: 'resolve-1',
    op: 'pr.thread.resolve',
    ref,
    thread: 'thread-1',
  } satisfies ForgeRequest;
  const editIssue = {
    operationId: 'issue-body-1',
    op: 'workitem.edit-body',
    ref,
    body: 'The contract.\n\n## Current scope\n\nA ruling.',
  } satisfies ForgeRequest;

  test('thread comment bodies reach callers and only their digests reach the audit', async () => {
    const result = await dispatch({ operationId: 'threads', op: 'pr.threads', ref });
    expect(result.response).toMatchObject({
      ok: true,
      result: { op: 'pr.threads', value: { threads: [{ id: 'thread-1', resolved: false }] } },
    });
    expect(JSON.stringify(result.response)).toContain('private thread body');
    expect(JSON.stringify(result.audit)).not.toContain('private thread body');
    expect(JSON.stringify(result.audit)).toContain(contentDigest('private thread body'));
  });

  test('a thread and each comment say when they were created, so a late comment is visible', async () => {
    const result = await dispatch({ operationId: 'threads', op: 'pr.threads', ref });
    if (!result.response.ok || result.response.result.op !== 'pr.threads')
      throw new Error(JSON.stringify(result.response));
    const [thread] = result.response.result.value.threads;
    expect(thread).toMatchObject({ createdAt: '2026-11-11T09:00:00Z', commit: 'a'.repeat(40) });
    const reviewedAt = Date.parse('2026-11-11T10:00:00Z');
    expect(
      thread?.comments
        .filter(comment => Date.parse(comment.createdAt ?? '') > reviewedAt)
        .map(c => c.id)
    ).toEqual(['c2']);
    expect(thread?.comments.map(comment => comment.commit)).toEqual(['a'.repeat(40), null]);
  });

  test('a plugin that predates creation times still answers pr.threads', async () => {
    const result = await dispatch(
      { operationId: 'threads', op: 'pr.threads', ref },
      'older-plugin'
    );
    if (!result.response.ok || result.response.result.op !== 'pr.threads')
      throw new Error(JSON.stringify(result.response));
    const [thread] = result.response.result.value.threads;
    expect(thread).not.toHaveProperty('createdAt');
    expect(thread?.comments.map(comment => comment.createdAt)).toEqual([undefined, undefined]);
  });

  test.each([reply, resolve, editIssue])(
    'an applied $op that answers the request is accepted',
    async request => {
      expect((await dispatch(request)).response).toMatchObject({
        ok: true,
        result: { op: request.op, value: { outcome: 'applied' } },
      });
    }
  );

  test.each([reply, resolve, editIssue])(
    'an applied $op that does not answer the request becomes outcome_unknown',
    async request => {
      expect((await dispatch(request, 'mismatch')).response).toMatchObject({
        ok: false,
        mutation: { op: request.op, outcome: 'outcome_unknown' },
      });
    }
  );

  test('conversation comment bodies reach callers and only their digests reach the audit', async () => {
    const result = await dispatch({
      operationId: 'comments',
      op: 'workitem.comments',
      subject: { kind: 'pr', ref },
    });
    expect(result.response).toMatchObject({
      ok: true,
      result: {
        op: 'workitem.comments',
        value: { comments: [{ id: '7', author: { login: 'maintainer' } }] },
      },
    });
    expect(JSON.stringify(result.response)).toContain('private conversation comment');
    expect(JSON.stringify(result.audit)).not.toContain('private conversation comment');
    expect(JSON.stringify(result.audit)).toContain(contentDigest('private conversation comment'));
  });

  test('patches and file text reach callers and only their digests reach the audit', async () => {
    const files = await dispatch({ operationId: 'files', op: 'pr.files', ref });
    const file = await dispatch({
      operationId: 'file',
      op: 'repo.file',
      repo: ref.repo,
      path: 'src/a.test.ts',
      revision: 'headsha',
    });
    for (const [result, content] of [
      [files, 'private patch'],
      [file, 'private file text'],
    ] as const) {
      expect(JSON.stringify(result.response)).toContain(content);
      expect(JSON.stringify(result.audit)).not.toContain(content);
      expect(JSON.stringify(result.audit)).toContain(contentDigest(content));
    }
    // A file the forge has no patch for stays distinguishable from an empty patch.
    expect(files.audit.result).toMatchObject({
      ok: true,
      result: { value: { files: [{ path: 'src/a.test.ts' }, { path: 'logo.png', patch: null }] } },
    });
  });

  test.each([
    {
      operationId: 'checks-1',
      op: 'checks.commit',
      repo: ref.repo,
      at: { kind: 'revision', revision: 'asked' },
    },
    {
      operationId: 'checks-2',
      op: 'checks.commit',
      repo: ref.repo,
      at: { kind: 'branch', name: 'release' },
    },
    { operationId: 'merge-state-1', op: 'pr.merge-state', ref },
    { operationId: 'file-1', op: 'repo.file', repo: ref.repo, path: 'src/a.ts', revision: 'asked' },
  ] satisfies ForgeRequest[])('a $op read that answers the request is accepted', async request => {
    expect((await dispatch(request)).response).toMatchObject({ ok: true });
  });

  test.each([
    {
      operationId: 'checks-1',
      op: 'checks.commit',
      repo: ref.repo,
      at: { kind: 'revision', revision: 'asked' },
    },
    {
      operationId: 'checks-2',
      op: 'checks.commit',
      repo: ref.repo,
      at: { kind: 'branch', name: 'release' },
    },
    { operationId: 'merge-state-1', op: 'pr.merge-state', ref },
    { operationId: 'file-1', op: 'repo.file', repo: ref.repo, path: 'src/a.ts', revision: 'asked' },
  ] satisfies ForgeRequest[])(
    'a $op read about another commit or pull request is an invalid response',
    async request => {
      expect((await dispatch(request, 'mismatch')).response).toMatchObject({
        ok: false,
        error: { kind: 'invalid_response' },
      });
    }
  );

  test('a plugin answering a named branch without its required set is an invalid response', async () => {
    const { response } = await dispatch(
      {
        operationId: 'checks-2',
        op: 'checks.commit',
        repo: ref.repo,
        at: { kind: 'branch', name: 'release' },
      },
      'no-required'
    );
    expect(response).toMatchObject({ ok: false, error: { kind: 'invalid_response' } });
  });

  test('a plugin answering merge state in the pre-base shape is told which field is missing', async () => {
    const { response } = await dispatch(
      { operationId: 'merge-state-1', op: 'pr.merge-state', ref },
      'old-shape'
    );
    expect(response).toMatchObject({ ok: false, error: { kind: 'invalid_response' } });
    const message = response.ok ? '' : response.error.message;
    expect(message).toContain('pr.merge-state');
    expect(message).toContain('result.value.base_branch');
    expect(message).toContain('result.value.base_revision');
  });
});

describe('a body the forge stored differently', () => {
  // Trailing spaces, which the `normalizing` forge trims on write.
  const body = `${marker}\nSecret line.  \nAnother.`;
  const writes = [
    { operationId: 'create', op: 'workitem.create', repo: ref.repo, title: 'T', body, marker },
    { operationId: 'pr-comment', op: 'comment.upsert', ref, marker, body },
    {
      operationId: 'item-comment',
      op: 'workitem.comment.upsert',
      subject: { kind: 'issue', ref },
      marker,
      body,
    },
    { operationId: 'pr-body', op: 'pr.edit', ref, headRevision: 'headsha', body },
    { operationId: 'reply', op: 'pr.thread.reply', ref, thread: 'thread-1', body },
    { operationId: 'issue-body', op: 'workitem.edit-body', ref, body },
  ] satisfies ForgeRequest[];

  /** The stored-body digest a body write's receipt carries. */
  const receiptDigest = (response: ForgeResponse): unknown => {
    if (!response.ok) throw new Error(JSON.stringify(response));
    const value = response.result.value as {
      bodyDigest?: string;
      comment?: { bodyDigest: string };
    };
    return value.bodyDigest ?? value.comment?.bodyDigest;
  };

  test.each(writes)('is applied and recorded as stored differently: $op', async request => {
    const result = await dispatch(request, 'normalizing');
    expect(result.response).toMatchObject({ ok: true, result: { value: { outcome: 'applied' } } });
    // The receipt names the body the forge stored, not the one it was sent.
    expect(receiptDigest(result.response)).toBe(contentDigest(body.replace(/[ \t]+$/gm, '')));
    expect(receiptDigest(result.response)).not.toBe(contentDigest(body));
    expect(result.audit.bodyStored).toBe('differently');
    expect(JSON.stringify(result.audit)).not.toContain('Secret line');
  });

  test.each(writes)('a body stored as asked is recorded so: $op', async request => {
    expect((await dispatch(request)).audit.bodyStored).toBe('as_requested');
  });

  test('a write that is not a body write carries no verdict', async () => {
    expect((await dispatch(ready, 'normalizing')).audit.bodyStored).toBeUndefined();
  });

  test.each(writes.filter(request => request.op.endsWith('comment.upsert')))(
    'a plugin that predates the upsert marker digest is believed when it stored the body exactly: $op',
    async request => {
      const result = await dispatch(request, 'older-plugin');
      expect(result.response).toMatchObject({
        ok: true,
        result: { value: { outcome: 'applied' } },
      });
      expect(result.audit.bodyStored).toBe('as_requested');
    }
  );
});

describe("a key in a write's text", () => {
  const root = mkdtempSync(join(tmpdir(), 'forge-masked-'));
  afterAll(() => removeTempTree(root));
  // Built from parts, so no scanner takes this file for a leak.
  const key = `sk-or-v1-${'0a1b2c3d'.repeat(8)}`;
  const said = `gateway refused ${key} today`;
  const masked = 'gateway refused [REDACTED] today';
  const keyMarker = `<!-- ${key} -->`;
  const maskedMarker = '<!-- [REDACTED] -->';
  const item = {
    subject: { kind: 'issue', ref },
    marker: keyMarker,
    body: `${keyMarker}\n${said}`,
  };
  const maskedItem = { marker: maskedMarker, body: `${maskedMarker}\n${masked}` };

  /** Dispatch `request`, and what the plugin process was sent. */
  async function received(request: ForgeRequest, credentialEnv?: Record<string, string>) {
    const calls = join(root, crypto.randomUUID());
    const args = [fixture, '--mode', 'temporary', '--calls', calls, '--fail', '0'];
    const discovery = await discoverPlugins({
      config: {
        plugins: [
          {
            plugin: 'mutator',
            command: process.execPath,
            args,
            ...(credentialEnv ? { token_env: Object.keys(credentialEnv)[0] } : {}),
          },
        ],
        scanPath: false,
      },
    });
    const { response, audit } = await dispatchForge(request, { discovery, credentialEnv });
    return { response, audit, sent: JSON.parse(readFileSync(calls, 'utf8')) as unknown };
  }

  const { title: _title, body: _body, ...editBase } = edit;
  const writes: [ForgeRequest, object][] = [
    [
      { ...create, title: said, body: said },
      { title: masked, body: masked },
    ],
    [
      { ...edit, title: said, body: said },
      { title: masked, body: masked },
    ],
    [{ ...editBase, title: said }, { title: masked }],
    [{ ...editBase, body: said }, { body: masked }],
    [{ operationId: 'issue-body', op: 'workitem.edit-body', ref, body: said }, { body: masked }],
    [
      { operationId: 'reply', op: 'pr.thread.reply', ref, thread: key, body: said },
      { body: masked },
    ],
    [{ ...upsert, marker: keyMarker, body: item.body }, maskedItem],
    [{ operationId: 'c', op: 'workitem.comment.upsert', ...item } as ForgeRequest, maskedItem],
    [
      {
        operationId: 'new',
        op: 'workitem.create',
        repo: ref.repo,
        title: said,
        marker: keyMarker,
        body: item.body,
      },
      { title: masked, ...maskedItem },
    ],
    [
      {
        operationId: 'review',
        op: 'pr.review.submit',
        ref,
        commit: 'headsha',
        key: 'run-1',
        summary: said,
        comments: [{ path: 'src/a.ts', line: 3, body: said }],
      },
      { summary: masked, comments: [{ path: 'src/a.ts', line: 3, body: masked }] },
    ],
    [
      {
        operationId: 'label',
        op: 'repo.label.ensure',
        repo: ref.repo,
        name: key,
        color: 'aabbcc',
        description: said,
      },
      { description: masked },
    ],
  ];

  test.each(writes.map(([request, text]) => ({ op: request.op, request, text })))(
    'never reaches the plugin, and the write is accepted and says so: $op',
    async ({ request, text }) => {
      const { response, audit, sent } = await received(request);
      // Only the authored text differs: a thread id or a label name is sent as given.
      expect(sent).toEqual({ ...request, ...text });
      expect(response).toMatchObject({ ok: true, result: { value: { outcome: 'applied' } } });
      expect(audit.textMasked).toBe(true);
    }
  );

  test("the write's own token never reaches the text either, whatever its format", async () => {
    const token = '0a1b2c3d'.repeat(5);
    const { audit, sent } = await received(
      { ...edit, body: `push failed with token ${token}` },
      { FORGE_TEST_TOKEN: token }
    );
    expect(sent).toEqual({ ...edit, body: 'push failed with token [REDACTED]' });
    expect(audit).toMatchObject({ textMasked: true, bodyStored: 'as_requested' });
  });

  test('a write without one is sent as given and says nothing', async () => {
    const { audit, sent } = await received(create);
    expect(sent).toEqual(create);
    expect(audit.textMasked).toBeUndefined();
  });
});

describe('temporary failures at the dispatch boundary', () => {
  const root = mkdtempSync(join(tmpdir(), 'forge-temporary-'));
  afterAll(() => removeTempTree(root));
  const view = {
    operationId: 'view-1',
    op: 'pr.view',
    selector: { kind: 'number', ref },
  } satisfies ForgeRequest;
  const in30 = '2026-12-09T12:30:00.000Z';

  /** Dispatch against a plugin whose first `fail` calls fail with `kind`. */
  async function temporary(
    request: ForgeRequest,
    fail: number,
    kind = 'unavailable',
    extraArgs: string[] = [],
    options: Parameters<typeof dispatchForge>[1] = {}
  ): Promise<{
    result: Awaited<ReturnType<typeof dispatchForge>>;
    calls: number;
    requests: unknown[];
    waits: number[];
  }> {
    const calls = join(root, crypto.randomUUID());
    const discovery = await discoverPlugins({
      config: {
        plugins: [
          {
            plugin: 'mutator',
            command: process.execPath,
            args: [
              fixture,
              '--mode',
              'temporary',
              '--calls',
              calls,
              '--fail',
              String(fail),
              '--kind',
              kind,
              ...extraArgs,
            ],
          },
        ],
        scanPath: false,
      },
    });
    const waits: number[] = [];
    const result = await dispatchForge(request, {
      discovery,
      sleep: async ms => {
        waits.push(ms);
      },
      waitForLimit: async ms => {
        waits.push(ms);
        return 'elapsed';
      },
      ...options,
    });
    const requests = readFileSync(calls, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as unknown);
    return { result, calls: requests.length, requests, waits };
  }

  test('a read that fails once and then succeeds returns the result and records the retry', async () => {
    const { result, calls, waits } = await temporary(view, 1);
    expect(result.response).toMatchObject({ ok: true, result: { op: 'pr.view' } });
    expect(result.audit.retries).toBe(1);
    expect(calls).toBe(2);
    expect(waits).toEqual([1_000]);
  });

  test('a read that stays unavailable stops at the bound and names its operation and subject', async () => {
    const { result, calls, waits } = await temporary(view, 99);
    expect(result.response).toEqual({
      operationId: 'view-1',
      ok: false,
      error: {
        kind: 'unavailable',
        message: 'the forge is down (pr.view on forge.example/a/b#42, retried 3 times)',
      },
    });
    expect(result.audit.retries).toBe(3);
    expect(calls).toBe(4);
    expect(waits).toEqual([1_000, 2_000, 4_000]);
  });

  test('a rate-limited read is not repeated within seconds, and nothing waits without a run', async () => {
    const { result, calls, waits } = await temporary(view, 99, 'rate_limited', [
      '--retry-at',
      in30,
    ]);
    expect(result.response).toMatchObject({
      ok: false,
      error: { kind: 'rate_limited', retryAt: in30 },
    });
    expect(calls).toBe(1);
    expect(waits).toEqual([]);
  });

  describe('a run-owned call waits out a rate limit and resends once', () => {
    const now = Date.parse('2026-12-09T12:00:00.000Z');
    /** Dispatch as a run would, recording what the host was told before it waited. */
    async function limited(
      request: ForgeRequest,
      fail: number,
      args: string[],
      onLimitWait?: (refused: Awaited<ReturnType<typeof dispatchForge>>['audit']) => Promise<void>
    ) {
      const told: Awaited<ReturnType<typeof dispatchForge>>['audit'][] = [];
      const run = await temporary(request, fail, 'rate_limited', args, {
        now: () => now,
        onLimitWait:
          onLimitWait ??
          (async refused => {
            told.push(refused);
          }),
      });
      return { ...run, told };
    }

    test('a refused merge waits until the reported reset and lands on the resend', async () => {
      // A message that says nothing of a limit: only `kind` and `retryAt` decide.
      const { result, calls, requests, waits, told } = await limited(merge, 1, [
        ...['--outcome', 'refused', '--retry-at', in30, '--message', 'request declined'],
      ]);
      expect(result.response).toMatchObject({ ok: true, result: { op: 'pr.merge' } });
      expect(calls).toBe(2);
      // The resend is the refused request itself: same target, method and approved head.
      expect(requests[1]).toEqual(requests[0]);
      expect(requests[0]).toMatchObject({
        operationId: 'merge',
        ref,
        method: 'squash',
        conditions: { head: 'headsha' },
      });
      expect(waits).toEqual([30 * 60_000 + 2_000]);
      expect(told).toHaveLength(1);
      expect(told[0]).toMatchObject({
        operationId: 'merge',
        result: { ok: false, error: { kind: 'rate_limited', retryAt: in30 } },
        limitWait: { until: new Date(now + 30 * 60_000 + 2_000).toISOString() },
      });
    });

    test.each(['outcome_unknown', 'verification_failed'])(
      'a rate-limited write whose outcome is %s is not resent',
      async outcome => {
        const { result, calls, waits, told } = await limited(merge, 1, [
          '--outcome',
          outcome,
          '--retry-at',
          in30,
        ]);
        expect(result.response).toMatchObject({ ok: false, mutation: { outcome } });
        expect(calls).toBe(1);
        expect(waits).toEqual([]);
        expect(told).toEqual([]);
      }
    );

    test.each(['conflict', 'authorization', 'not_found'])(
      'a refused merge of kind %s is not waited on or resent',
      async kind => {
        const told: unknown[] = [];
        const { result, calls, waits } = await temporary(
          merge,
          1,
          kind,
          ['--outcome', 'refused', '--retry-at', in30],
          {
            now: () => now,
            onLimitWait: async refused => {
              told.push(refused);
            },
          }
        );
        expect(result.response).toMatchObject({
          ok: false,
          error: { kind },
          mutation: { outcome: 'refused' },
        });
        expect(calls).toBe(1);
        expect(waits).toEqual([]);
        expect(told).toEqual([]);
      }
    );

    test('a rate-limited read without a reset waits the rate-limit backoff, once', async () => {
      const { result, calls, waits } = await limited(view, 1, []);
      expect(result.response).toMatchObject({ ok: true });
      expect(calls).toBe(2);
      expect(waits).toHaveLength(1);
      expect(waits[0]).toBeGreaterThanOrEqual(RATE_LIMIT_BACKOFF_MS / 2);
      expect(waits[0]).toBeLessThanOrEqual((RATE_LIMIT_BACKOFF_MS * 3) / 2);
    });

    test('a reported reset that has already passed waits the margin from now, not the backoff', async () => {
      const passed = new Date(now - 5_000).toISOString();
      const { result, calls, waits, told } = await limited(view, 1, ['--retry-at', passed]);
      expect(result.response).toMatchObject({ ok: true });
      expect(calls).toBe(2);
      expect(waits).toEqual([2_000]);
      expect(told[0]).toMatchObject({
        limitWait: { until: new Date(now + 2_000).toISOString() },
      });
    });

    test('a reset past the cap fails at once with the reset', async () => {
      const late = new Date(now + 66 * 60_000).toISOString();
      const { result, calls, waits } = await limited(view, 1, ['--retry-at', late]);
      expect(result.response).toMatchObject({
        ok: false,
        error: { kind: 'rate_limited', retryAt: late },
      });
      expect(calls).toBe(1);
      expect(waits).toEqual([]);
    });

    test('a wait that cannot be recorded is not taken', async () => {
      const { result, calls, waits } = await limited(view, 1, ['--retry-at', in30], async () => {
        throw new Error('the store is down');
      });
      expect(result.response).toMatchObject({ ok: false, error: { kind: 'rate_limited' } });
      expect(calls).toBe(1);
      expect(waits).toEqual([]);
    });

    test('an interrupted wait answers the refusal with its reset and sends nothing again', async () => {
      const told: unknown[] = [];
      const { result, calls } = await temporary(view, 1, 'rate_limited', ['--retry-at', in30], {
        now: () => now,
        onLimitWait: async refused => {
          told.push(refused);
        },
        waitForLimit: async () => 'interrupted',
      });
      expect(result.response).toMatchObject({
        ok: false,
        error: { kind: 'rate_limited', retryAt: in30 },
      });
      // The run was told of the wait; the answer is the refusal itself, not a waited attempt.
      expect(told).toHaveLength(1);
      expect(result.audit.limitWait).toBeUndefined();
      expect(calls).toBe(1);
    });

    test('a second refusal is the answer, with no second wait', async () => {
      const { result, calls, waits, told } = await limited(view, 2, ['--retry-at', in30]);
      expect(result.response).toMatchObject({ ok: false, error: { kind: 'rate_limited' } });
      expect(calls).toBe(2);
      expect(waits).toHaveLength(1);
      expect(told).toHaveLength(1);
    });

    test('an unavailable read keeps its short repeats', async () => {
      const { result, waits } = await temporary(view, 1, 'unavailable', [], {
        now: () => now,
        onLimitWait: async () => {
          throw new Error('not called');
        },
      });
      expect(result.response).toMatchObject({ ok: true });
      expect(waits).toEqual([1_000]);
    });
  });

  test('a mutation that fails temporarily runs once and keeps its outcome', async () => {
    const { result, calls, waits } = await temporary(edit, 99);
    expect(result.response).toMatchObject({
      ok: false,
      error: { kind: 'unavailable' },
      mutation: { op: 'pr.edit', outcome: 'outcome_unknown' },
    });
    expect(result.audit.retries).toBe(0);
    expect(calls).toBe(1);
    expect(waits).toEqual([]);
  });
});
