import { createHash } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { remoteDispatchHosts, type DispatchHosts, type PluginDiscovery } from './discovery';
import {
  contentDigest,
  summarizeChecks,
  type ForgeRequest,
  type ForgeResponse,
} from './operations';
import { matchesForgeOperationResponse, mismatchedResultField, storedBody } from './response-match';

const metadata = {
  protocol: 1 as const,
  name: 'test',
  version: '1.0.0',
  forge: 'test',
  hosts: ['forge.example'],
  capabilities: ['resolve' as const],
  token_env: [],
};

const discovery: PluginDiscovery = {
  plugins: [],
  unavailable: [],
  byHost: new Map(),
  remoteAliases: new Map([
    ['ssh.forge.example', 'forge.example'],
    ['ssh.forge.example:443', 'forge.example'],
  ]),
  hostConfig: new Map(),
  pluginTokenEnv: new Map(),
};

const forgeHosts: DispatchHosts = {
  repository: 'forge.example',
  selected: 'forge.example',
};

test.each([
  ['SSH.FORGE.EXAMPLE', 'FORGE.EXAMPLE', true],
  ['ssh.forge.example:443', 'forge.example', true],
  ['ssh.forge.example', 'ssh.forge.example', false],
  ['ssh.forge.example', 'other.example', false],
  ['undeclared.example', 'forge.example', false],
  ['ssh.forge.example:8443', 'forge.example', false],
] as const)('an alias %s accepts only its declared canonical host %s', (host, observed, valid) => {
  const remote = `ssh://git@${host}/team/repo.git`;
  expect(
    matchesForgeOperationResponse(
      { operationId: 'alias', op: 'resolve', remote },
      {
        operationId: 'alias',
        ok: true,
        result: {
          op: 'resolve',
          value: {
            kind: 'resolved',
            forge: 'test',
            repo: { host: observed, path: 'team/repo' },
            plugin: { name: 'test', version: '1.0.0' },
          },
        },
      },
      metadata,
      remoteDispatchHosts(discovery, remote, host.toLowerCase())
    )
  ).toBe(valid);
});

test.each([
  ['https://forge.example/team/repo', 'forge.example', true],
  ['https://forge.example:443/team/repo', 'forge.example', true],
  ['https://forge.example:443/team/repo', 'other.example', false],
  ['https://forge.example:8443/team/repo', 'forge.example', false],
  ['https://forge.example:8443/team/repo', 'forge.example:8443', true],
  ['http://forge.example:80/team/repo', 'forge.example', false],
  ['http://forge.example:443/team/repo', 'forge.example', false],
  ['ssh://git@forge.example:443/team/repo', 'forge.example', false],
  ['ssh://git@forge.example:443/team/repo', 'forge.example:443', true],
  ['ssh://git@forge.example:22/team/repo', 'forge.example:22', true],
  ['ssh://git@forge.example:22/team/repo', 'forge.example', true],
  ['git@forge.example:team/repo.git', 'forge.example', true],
] as const)('validates normalized resolver identity for %s returning %s', (remote, host, valid) => {
  const requestedHost = remote.includes('://')
    ? remote.split('://')[1].split('/')[0].replace('git@', '')
    : 'forge.example';
  expect(
    matchesForgeOperationResponse(
      { operationId: 'identity', op: 'resolve', remote },
      {
        operationId: 'identity',
        ok: true,
        result: {
          op: 'resolve',
          value: {
            kind: 'resolved',
            forge: 'test',
            repo: { host, path: 'team/repo' },
            plugin: { name: 'test', version: '1.0.0' },
          },
        },
      },
      metadata,
      remoteDispatchHosts(discovery, remote, requestedHost)
    )
  ).toBe(valid);
});

test('a resolved answer to an issue or pull request URL must name its subject', () => {
  const resolved = (subject?: { kind: 'pr'; number: number }) => ({
    operationId: 'web',
    ok: true as const,
    result: {
      op: 'resolve' as const,
      value: {
        kind: 'resolved' as const,
        forge: 'test',
        repo: { host: 'forge.example', path: 'team/repo' },
        plugin: { name: 'test', version: '1.0.0' },
        ...(subject ? { subject } : {}),
      },
    },
  });
  const request = {
    operationId: 'web',
    op: 'resolve' as const,
    remote: 'https://forge.example/team/repo/pull/1',
    web: true as const,
  };
  const matches = (response: ReturnType<typeof resolved>) =>
    matchesForgeOperationResponse(request, response, metadata, forgeHosts);
  expect(matches(resolved({ kind: 'pr', number: 1 }))).toBe(true);
  expect(matches(resolved())).toBe(false);
});

test('an applied review answers the request only when it echoes its commit, key and comments in order', () => {
  const ref = { repo: { host: 'forge.example', path: 'team/repo' }, number: 7 };
  const request = {
    operationId: 'review',
    op: 'pr.review.submit' as const,
    ref,
    commit: 'commit-a',
    key: 'run-1',
    summary: 'Two findings.',
    comments: [
      { path: 'a.ts', line: 3, body: 'one' },
      { path: 'b.ts', line: 9, body: 'two' },
    ],
  };
  const placed = [
    { path: 'a.ts', line: 3, placed: 'inline' as const },
    { path: 'b.ts', line: 9, placed: 'summary' as const },
  ];
  const answer = (overrides: { commit?: string; comments?: typeof placed } = {}) =>
    matchesForgeOperationResponse(
      request,
      {
        operationId: 'review',
        ok: true,
        result: {
          op: 'pr.review.submit',
          value: {
            target: ref,
            outcome: 'applied',
            changed: true,
            review: {
              ref,
              id: '100',
              url: 'https://forge.example/team/repo/pull/7#review-100',
              commit: overrides.commit ?? 'commit-a',
              key: 'run-1',
              bodyDigest: 'digest',
            },
            comments: overrides.comments ?? placed,
          },
        },
      },
      metadata,
      forgeHosts
    );
  expect(answer()).toBe(true);
  expect(answer({ commit: 'commit-b' })).toBe(false);
  expect(answer({ comments: [...placed].reverse() })).toBe(false);
  expect(answer({ comments: placed.slice(0, 1) })).toBe(false);
});

test('a checks observation answers a revision request only at that revision', () => {
  const ref = { repo: { host: 'forge.example', path: 'team/repo' }, number: 7 };
  const request = (revision?: string) => ({
    operationId: 'checks',
    op: 'checks.state' as const,
    ref,
    ...(revision === undefined ? {} : { revision }),
  });
  const observation = (revision: string) => ({
    operationId: 'checks',
    ok: true as const,
    result: {
      op: 'checks.state' as const,
      value: {
        ref,
        revision,
        units: [],
        summary: summarizeChecks([]),
        required: null,
      },
    },
  });
  const matches = (requested: string | undefined, answered: string) =>
    matchesForgeOperationResponse(request(requested), observation(answered), metadata, forgeHosts);
  expect(matches('pinned', 'pinned')).toBe(true);
  expect(matches('pinned', 'head')).toBe(false);
  expect(matches(undefined, 'head')).toBe(true);
});

test('a stored attachment answers the request only when its digest, size and type are those of the bytes sent', () => {
  const repo = { host: 'forge.example', path: 'team/repo' };
  const bytes = Buffer.from('image bytes');
  const request = {
    operationId: 'attach',
    op: 'attachment.put' as const,
    repo,
    contentType: 'image/png' as const,
    content: bytes.toString('base64'),
  };
  const digest = createHash('sha256').update(bytes).digest('hex');
  const answer = (
    overrides: { digest?: string; bytes?: number; contentType?: 'image/png' | 'image/gif' } = {}
  ) =>
    matchesForgeOperationResponse(
      request,
      {
        operationId: 'attach',
        ok: true,
        result: {
          op: 'attachment.put',
          value: {
            target: repo,
            outcome: 'applied',
            changed: true,
            attachment: {
              url: `https://forge.example/team/repo/blob/c1/${digest}.png?raw=true`,
              digest: overrides.digest ?? digest,
              bytes: overrides.bytes ?? bytes.byteLength,
              contentType: overrides.contentType ?? 'image/png',
            },
          },
        },
      },
      metadata,
      forgeHosts
    );
  expect(answer()).toBe(true);
  expect(answer({ digest: 'f'.repeat(64) })).toBe(false);
  expect(answer({ bytes: bytes.byteLength + 1 })).toBe(false);
  expect(answer({ contentType: 'image/gif' })).toBe(false);
});

test('a merge refusal answers only for the requested pull request, with a merge time only when observed merged', () => {
  const repo = { host: 'forge.example', path: 'team/repo' };
  const request = {
    operationId: 'merge',
    op: 'pr.merge' as const,
    ref: { repo, number: 51 },
    method: 'squash' as const,
    conditions: { head: 'head' },
  };
  const refusal = (number: number, state: 'merged' | 'closed' = 'merged') => ({
    operationId: 'merge',
    ok: false as const,
    error: { kind: 'conflict' as const, message: 'already merged' },
    mutation: {
      op: 'pr.merge' as const,
      target: request.ref,
      outcome: 'refused' as const,
      merge: {
        method: 'squash' as const,
        conditions: request.conditions,
        merged_at: '2026-11-20T09:30:00Z',
      },
      observed: {
        repo,
        number,
        schemaVersion: 1 as const,
        url: `https://forge.example/team/repo/pull/${String(number)}`,
        head: 'feat',
        base: 'dev',
        is_draft: false,
        state,
        head_repo: repo,
        head_revision: 'head',
        base_revision: 'base',
        maintainer_can_modify: null,
      },
    },
  });
  expect(matchesForgeOperationResponse(request, refusal(51), metadata, forgeHosts)).toBe(true);
  expect(matchesForgeOperationResponse(request, refusal(52), metadata, forgeHosts)).toBe(false);
  expect(matchesForgeOperationResponse(request, refusal(51, 'closed'), metadata, forgeHosts)).toBe(
    false
  );
});

describe('body-write receipts', () => {
  const ref = { repo: { host: 'forge.example', path: 'team/repo' }, number: 7 };
  const marker = '<!-- report -->';
  const body = `${marker}\nRound 1`;
  const upsert = { operationId: 'upsert', op: 'comment.upsert', ref, marker, body } as const;
  const upserted = (facts: { bodyDigest: string; markerDigest?: string }): ForgeResponse => ({
    operationId: 'upsert',
    ok: true,
    result: {
      op: 'comment.upsert',
      value: {
        target: ref,
        outcome: 'applied',
        changed: true,
        comment: { ref, id: '1', url: 'https://forge.example/c/1', bodyDigest: facts.bodyDigest },
        ...(facts.markerDigest ? { markerDigest: facts.markerDigest } : {}),
      },
    },
  });
  const matches = (request: ForgeRequest, response: ForgeResponse): boolean =>
    matchesForgeOperationResponse(request, response, metadata, forgeHosts);

  test('an upsert proves its marked comment by marker digest, or by the exact body without one', () => {
    const rewritten = contentDigest(`${marker}\nRound 1 rewritten`);
    expect(
      matches(upsert, upserted({ bodyDigest: rewritten, markerDigest: contentDigest(marker) }))
    ).toBe(true);
    expect(matches(upsert, upserted({ bodyDigest: contentDigest(body) }))).toBe(true);
    // A wrong marker digest is refused even when the body is exactly the requested one.
    const wrong = upserted({
      bodyDigest: contentDigest(body),
      markerDigest: contentDigest('other'),
    });
    expect(matches(upsert, wrong)).toBe(false);
    expect(mismatchedResultField(upsert, wrong)).toBeUndefined();
    // Neither proof: the receipt could name any comment on the item, and the field is named.
    const unproved = upserted({ bodyDigest: rewritten });
    expect(matches(upsert, unproved)).toBe(false);
    expect(mismatchedResultField(upsert, unproved)).toBe('markerDigest');
  });

  test('an edit receipt must name the requested target, pull request, head and title', () => {
    const edit = {
      operationId: 'edit',
      op: 'pr.edit',
      ref,
      headRevision: 'headsha',
      title: 'New title',
      body,
    } as const;
    const edited = (
      facts: { target?: typeof ref; number?: number; head?: string; title?: string } = {}
    ): ForgeResponse => ({
      operationId: 'edit',
      ok: true,
      result: {
        op: 'pr.edit',
        value: {
          target: facts.target ?? ref,
          outcome: 'applied',
          changed: true,
          pr: {
            schemaVersion: 1,
            repo: ref.repo,
            number: facts.number ?? ref.number,
            url: 'https://forge.example/team/repo/pull/7',
            head: 'feature',
            base: 'dev',
            is_draft: false,
            state: 'open',
            head_repo: ref.repo,
            head_revision: facts.head ?? 'headsha',
            base_revision: null,
            maintainer_can_modify: null,
          },
          titleDigest: contentDigest(facts.title ?? edit.title),
          bodyDigest: contentDigest('stored'),
        },
      },
    });
    expect(matches(edit, edited())).toBe(true);
    expect(matches(edit, edited({ target: { ...ref, number: 8 } }))).toBe(false);
    expect(matches(edit, edited({ number: 8 }))).toBe(false);
    expect(matches(edit, edited({ head: 'another' }))).toBe(false);
    expect(matches(edit, edited({ title: 'Old title' }))).toBe(false);
    expect(storedBody(edit, edited())).toBe('differently');

    // An edit of one text says nothing about the other.
    const { title: _title, ...bodyOnly } = edit;
    expect(matches(bodyOnly, edited({ title: 'Old title' }))).toBe(true);
    const { body: _body, ...titleOnly } = edit;
    expect(matches(titleOnly, edited())).toBe(true);
    expect(storedBody(titleOnly, edited())).toBeUndefined();
  });
});

test('a push is answered only by the open pull request at the pushed commit', () => {
  const commit = 'b'.repeat(40);
  const ref = { repo: { host: 'forge.example', path: 'a/b' }, number: 7 };
  const answers = (pr: { head_revision?: string; state?: 'closed' }) =>
    matchesForgeOperationResponse(
      {
        operationId: 'push',
        op: 'pr.push',
        ref,
        checkout: '/work/app',
        commit,
        expectedHead: 'a'.repeat(40),
      },
      {
        operationId: 'push',
        ok: true,
        result: {
          op: 'pr.push',
          value: {
            target: ref,
            outcome: 'applied',
            changed: true,
            pr: {
              schemaVersion: 1,
              ...ref,
              url: 'https://forge.example/a/b/pull/7',
              head: 'feature',
              base: 'dev',
              is_draft: false,
              state: 'open',
              head_repo: ref.repo,
              head_revision: commit,
              base_revision: null,
              maintainer_can_modify: null,
              ...pr,
            },
          },
        },
      },
      metadata,
      forgeHosts
    );
  expect(answers({})).toBe(true);
  expect(answers({ head_revision: 'a'.repeat(40) })).toBe(false);
  expect(answers({ state: 'closed' })).toBe(false);
});
