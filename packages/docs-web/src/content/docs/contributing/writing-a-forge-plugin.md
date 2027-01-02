---
title: Write a forge plugin
description: Read this when you write a plugin that connects Archon to a forge other than GitHub.
sidebar:
  order: 3
---

A forge plugin lets `archon forge` and the workflows that call it work with a forge other than GitHub. It is an executable that Archon starts once per operation. This guide builds a small one for an invented product, Example Forge, checks it with the conformance suite, loads it into Archon and publishes it.

You need [Bun](https://bun.sh) and Git. The contract is TypeScript, but the protocol is JSON over stdin and stdout, so a plugin can be written in any language. See the [executable protocol](#executable-protocol).

The maintained GitHub plugin is the full-size example. Start at [`plugin.ts`](https://github.com/coleam00/Archon/blob/dev/packages/adapters/src/forge/github/plugin.ts) for the process and [`operations.ts`](https://github.com/coleam00/Archon/blob/dev/packages/adapters/src/forge/github/operations.ts) for its metadata and dispatch.

## What Archon decides for you

The host is the Archon process that runs your plugin. Do not repeat these decisions in the plugin:

| Question | Who decides |
| --- | --- |
| Which plugin serves a repository | The host matches the remote's `host[:port]` with the hosts your metadata claims and the operator's `forge.hosts`. |
| Which credential to use | The host reads the variables named in your `token_env`, and passes the value as `ARCHON_FORGE_TOKEN`. If the operator's config sets `token_env` for the plugin or the host, the host reads only that variable; the host's setting wins. |
| Whether an operation is supported | The host refuses an operation your metadata does not list, before it starts the plugin for it. |
| Whether to retry | The host repeats a read that fails with `unavailable`. For a workflow node's call it waits out a `rate_limited` call that applied nothing (a read, or a write you report as `refused`) until your `retryAt` and sends it once more. It never repeats any other failed write. |
| Whether an answer is valid | The host checks each answer with the operation's schema and against the request. |
| Timeouts, audit records and token redaction | The host applies them to every operation. It also [masks secrets in the text of a write](/reference/forge/) before your plugin gets it. |

Your plugin reads remotes, calls the forge's API, and reports what happened.

Webhooks that start a conversation, cloning a repository on first mention and clone credentials are not part of this contract yet. [Issue 6920](https://github.com/coleam00/Archon/issues/6920) adds them.

## Get the contract

`@archon/forge` is not published to npm. Until it is, copy it and the one Archon package it depends on, `@archon/paths`, from the Archon repository into your own. `main` is the latest release:

```sh
git clone --depth 1 --branch main https://github.com/coleam00/Archon.git archon-src
mkdir -p archon-forge-example/vendor archon-forge-example/src
cp -R archon-src/packages/forge archon-src/packages/paths archon-forge-example/vendor/
git -C archon-src rev-parse HEAD > archon-forge-example/vendor/ARCHON_COMMIT
cd archon-forge-example
```

Commit `vendor/`. To update the contract, replace both directories from a newer release. Import only from `@archon/forge`; `@archon/paths` is internal to Archon and can change without notice.

The workspace entry in `package.json` makes the copies resolve under their own names:

```json title="package.json"
{
  "name": "archon-forge-example",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "workspaces": ["vendor/*"],
  "dependencies": { "@archon/forge": "workspace:*", "zod": "^4" },
  "devDependencies": { "@types/bun": "latest", "typescript": "^5" }
}
```

```json title="tsconfig.json"
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "lib": ["ES2022"],
    "types": ["bun"],
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true,
    "resolveJsonModule": true
  },
  "include": ["src", "conformance.test.ts"]
}
```

```sh
bun install
```

## Declare the plugin

Archon runs `<plugin> metadata` to learn what the plugin is. This call gets no credential.

```ts title="src/metadata.ts"
import type { PluginMetadata } from '@archon/forge';

export const metadata = {
  protocol: 1,
  name: 'example',
  version: '0.1.0',
  forge: 'example',
  hosts: ['forge.example.com'],
  capabilities: ['resolve', 'checks.state', 'pr.close'],
  token_env: ['EXAMPLE_FORGE_TOKEN'],
  display: { name: 'Example Forge' },
} satisfies PluginMetadata;
```

- `name` must match the executable: `archon-forge-example` must report `example`. A name is lowercase letters and digits, in words joined by single hyphens (`gitlab`, `my-forge`). Discovery skips an `archon-forge-` executable whose name breaks this rule, such as `archon-forge-my_forge` or `archon-forge-gl-`, and says why on stderr. On Windows the executable also ends in `.exe`.
- `forge` names the product. Two plugins for the same product can share it.
- `hosts` lists the hosts every user of this forge has, such as a public service. Leave it empty for a product that is only self-hosted. The operator then maps each server under [`forge.hosts`](/reference/forge/#github-enterprise-and-other-hosts). Two plugins that claim one host fail discovery.
- `capabilities` lists the operations you implement, and tokens for optional parts of them, such as `checks.commit:since` for reading a branch from a commit on. [`forgeRequestSchema`](https://github.com/coleam00/Archon/blob/dev/packages/forge/src/operations.ts) defines every operation, and `archon forge <operation> --help` prints one operation's request. Start with `resolve`, and add `pr.view` early: with it, `archon forge check` for a `repo` or `remote` also tests whether the forge accepts the credential. [Worktree cleanup](#let-worktree-cleanup-recognise-merges) needs it too.
- `token_env` names the variables that can hold the credential, in the order the host tries them.

`pluginMetadataSchema` in the same file describes the optional fields.

## Call the forge

The host does not read your forge's error text, and neither should you. Choose the error `kind` from the status code, a documented header or an error code:

```ts title="src/api.ts"
import type { ForgeError, PrRef } from '@archon/forge';
import { z } from 'zod';

// Archon refuses a pull request record with an empty name, so an empty one is refused here.
const text = z.string().trim().min(1);
const pullSchema = z.object({
  url: z.url(),
  state: z.enum(['open', 'closed', 'merged']),
  draft: z.boolean(),
  /** `repo` is the fork a pull request comes from, or null when it was deleted. */
  head: z.object({ branch: text, sha: text, repo: text.nullable() }),
  base: z.object({ branch: text, sha: text }),
});
export type Pull = z.infer<typeof pullSchema>;
const checkSchema = z.object({
  id: text,
  name: text,
  status: z.enum(['queued', 'running', 'done']),
  passed: z.boolean().nullable(),
});
export type Check = z.infer<typeof checkSchema>;

/** `detail.status` is set only when the forge answered. */
export class ApiError extends Error {
  constructor(readonly detail: ForgeError) {
    super(detail.message);
  }
}

function errorKind(status: number): ForgeError['kind'] {
  if (status === 401 || status === 403) return 'authorization';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 429) return 'rate_limited';
  return status >= 500 ? 'unavailable' : 'forge_error';
}

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export class Api {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: Fetch = fetch
  ) {}

  pull = (ref: PrRef) => this.read(ref, `pulls/${ref.number}`, pullSchema);
  checks = (ref: PrRef, sha: string) =>
    this.read(ref, `commits/${encodeURIComponent(sha)}/checks`, z.array(checkSchema));
  closePull = (ref: PrRef) =>
    this.send(ref, `pulls/${ref.number}`, {
      method: 'PATCH',
      body: JSON.stringify({ state: 'closed' }),
    });

  private async read<T>(ref: PrRef, path: string, schema: z.ZodType<T>): Promise<T> {
    const response = await this.send(ref, path);
    try {
      return schema.parse(await response.json());
    } catch {
      throw new ApiError({ kind: 'forge_error', message: 'The forge sent an unexpected answer' });
    }
  }

  private async send(ref: PrRef, path: string, init: RequestInit = {}): Promise<Response> {
    const repo = ref.repo.path.split('/').map(encodeURIComponent).join('/');
    let response: Response;
    try {
      response = await this.fetchImpl(`https://${ref.repo.host}/api/repos/${repo}/${path}`, {
        ...init,
        headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      });
    } catch {
      throw new ApiError({ kind: 'unavailable', message: 'The forge did not answer' });
    }
    const { status } = response;
    if (!response.ok)
      throw new ApiError({
        kind: errorKind(status),
        message: `The forge answered ${status}`,
        status,
      });
    return response;
  }
}
```

If your forge reports a rate limit with another status, such as a 403 with a `retry-after` header, map that to `rate_limited` too.

The API address comes from `ref.repo.host`, because the request names the server. The plugin process gets a short list of system variables, `ARCHON_FORGE_TOKEN` and, for some reads, `ARCHON_FORGE_CACHE_DIR`, and no other part of Archon's environment. (A plugin whose metadata says `forge: "github"` also gets `GITHUB_URL`.) If the plugin needs a setting, the operator passes it in `args` under `forge.plugins`.

`ARCHON_FORGE_CACHE_DIR` names a directory of your plugin's own, which may not exist yet. The host sets it on the reads that poll for changes. A read that gets it may keep its answers there and reuse one, but only when the forge confirms in that same read that the answer is still current, such as with a `304` to an ETag. Never reuse an answer by its age or for another credential, and never write the token there. Remove entries you no longer use. A plugin that ignores the variable is correct; it only spends more of the forge's quota.

## Implement the operations

```ts title="src/operations.ts"
import {
  concludedCheckStates,
  isMutationRequest,
  mutationAttempt,
  mutationTarget,
  parseRemoteUrl,
  summarizeChecks,
  type CheckObservation,
  type ForgeError,
  type ForgeMutationFailure,
  type ForgePrRecord,
  type ForgeRequest,
  type ForgeResponse,
  type PrRef,
  type RepoRef,
} from '@archon/forge';
import { Api, ApiError, type Check, type Fetch, type Pull } from './api';
import { metadata } from './metadata';

type Request<Op extends ForgeRequest['op']> = Extract<ForgeRequest, { op: Op }>;

/** `git@host:owner/repo.git`, or an http(s), ssh, git+ssh or ssh+git URL. Anything else is not ours. */
function parseRemote(value: string | null): RepoRef | null {
  const remote = value?.trim();
  if (!remote) return null;
  let host: string;
  let path: string;
  const scp = /^(?:[^@\s/]+@)?(\[[^\]/\s]+\]|[^[:/\s]+):(.+)$/.exec(remote);
  if (scp && !remote.includes('://')) {
    host = scp[1].toLowerCase();
    path = scp[2];
  } else {
    try {
      const parsed = parseRemoteUrl(remote);
      const schemes = ['http:', 'https:', 'ssh:', 'git+ssh:', 'ssh+git:'];
      if (!schemes.includes(parsed.url.protocol)) return null;
      host = parsed.host;
      // An encoded slash is part of a name, which this forge does not allow.
      if (/%2f/i.test(parsed.pathname)) return null;
      path = decodeURIComponent(parsed.pathname);
    } catch {
      return null;
    }
  }
  const segments = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '').split('/');
  // This forge has exactly owner/repo. More segments would be a server under a sub-path.
  if (segments.length !== 2 || segments.some(part => ['', '.', '..'].includes(part))) return null;
  return { host, path: segments.join('/') };
}

function prRecord(ref: PrRef, pull: Pull): ForgePrRecord {
  return {
    ...ref,
    schemaVersion: 1,
    url: pull.url,
    head: pull.head.branch,
    base: pull.base.branch,
    is_draft: pull.draft,
    state: pull.state,
    head_repo: pull.head.repo === null ? null : { host: ref.repo.host, path: pull.head.repo },
    head_revision: pull.head.sha,
    base_revision: pull.base.sha,
    maintainer_can_modify: null,
  };
}

function observeCheck({ id, name, status, passed }: Check): CheckObservation {
  const unit = { kind: 'check' as const, id, name };
  if (status !== 'done')
    return {
      unit,
      nativeState: status,
      phase: status === 'running' ? 'running' : 'pending',
      nativeResult: null,
      result: null,
      state: 'pending',
    };
  const result = passed === null ? 'unknown' : passed ? 'success' : 'failure';
  return {
    unit,
    nativeState: status,
    phase: 'completed',
    nativeResult: String(passed),
    result,
    state: concludedCheckStates[result],
  };
}

async function checksState(request: Request<'checks.state'>, api: Api): Promise<ForgeResponse> {
  const { operationId, op, ref } = request;
  const revision = request.revision ?? (await api.pull(ref)).head.sha;
  const units = (await api.checks(ref, revision)).map(observeCheck);
  return {
    operationId,
    ok: true,
    // `required: null` says this plugin did not read which checks the base branch requires.
    result: { op, value: { ref, revision, units, summary: summarizeChecks(units), required: null } },
  };
}

async function closePull(request: Request<'pr.close'>, api: Api): Promise<ForgeResponse> {
  const { operationId, op, ref } = request;
  const applied = (pull: Pull, changed: boolean): ForgeResponse => ({
    operationId,
    ok: true,
    result: { op, value: { target: ref, outcome: 'applied', changed, pr: prRecord(ref, pull) } },
  });
  const failed = (error: ForgeError, mutation: ForgeMutationFailure): ForgeResponse => ({
    operationId,
    ok: false,
    error,
    mutation,
  });

  // A failure before the write throws, and `handle` answers it as refused.
  const before = await api.pull(ref);
  if (before.state === 'closed') return applied(before, false);
  if (before.state === 'merged')
    return failed(
      { kind: 'conflict', message: 'The pull request is already merged' },
      { op, target: ref, outcome: 'refused', observed: prRecord(ref, before) }
    );

  try {
    await api.closePull(ref);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    // A 4xx is the forge's own refusal. With any other failure, the write may have landed.
    const { status } = error.detail;
    if (status !== undefined && status < 500) throw error;
    return failed(error.detail, { op, target: ref, outcome: 'outcome_unknown' });
  }

  const leaveBehind = 'The forge accepted the close; the pull request may be closed.';
  try {
    const after = await api.pull(ref);
    if (after.state === 'closed') return applied(after, true);
    return failed(
      { kind: 'invalid_response', message: 'The pull request did not read back as closed' },
      { op, target: ref, outcome: 'verification_failed', leaveBehind, observed: prRecord(ref, after) }
    );
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return failed(error.detail, { op, target: ref, outcome: 'verification_failed', leaveBehind });
  }
}

function resolve(request: Request<'resolve'>): ForgeResponse {
  const { operationId, op } = request;
  const repo = parseRemote(request.remote);
  const { name, version, forge } = metadata;
  return {
    operationId,
    ok: true,
    result: {
      op,
      value: repo
        ? { kind: 'resolved', forge, repo, plugin: { name, version } }
        : { kind: 'none', forge: 'none' },
    },
  };
}

export async function handle(
  request: ForgeRequest,
  token: string | undefined,
  fetchImpl?: Fetch
): Promise<ForgeResponse> {
  // Every failed write names its outcome. Here nothing was written.
  const refused = (error: ForgeError): ForgeResponse => ({
    operationId: request.operationId,
    ok: false,
    error,
    ...(isMutationRequest(request)
      ? {
          mutation: {
            op: request.op,
            target: mutationTarget(request),
            outcome: 'refused',
            ...mutationAttempt(request),
          },
        }
      : {}),
  });
  if (request.op === 'resolve') return resolve(request);
  if (!token) return refused({ kind: 'no_credential', message: 'ARCHON_FORGE_TOKEN is not set' });
  const api = new Api(token, fetchImpl);
  try {
    switch (request.op) {
      case 'checks.state':
        return await checksState(request, api);
      case 'pr.close':
        return await closePull(request, api);
      default:
        return refused({ kind: 'unsupported_op', message: `${request.op} is not supported` });
    }
  } catch (error) {
    if (error instanceof ApiError) return refused(error.detail);
    throw error;
  }
}
```

### Read a remote

`resolve` turns a Git remote into `{host, path}` without a network call. `parseRemoteUrl` keeps a port that the standard `URL` class drops, such as an explicit `:443`. It reads URLs only, so the example handles the `git@host:owner/repo.git` form itself. Archon passes the remote as it was registered: trim whitespace, and read `git+ssh://` and `ssh+git://` as SSH. Return the host the remote names, not one from your `hosts` list: the operator may have mapped another server to your plugin. For an SSH remote on port 22 you may return the host with or without `:22`. Archon records it without, unless a host claim names port 22.

Return `none` for a remote that is not a repository on this forge.

A forge served under a path, such as `https://example.com/git/`, is not supported. A host claim is `host[:port]` and has no place for a path, so a `forge.hosts` key that contains one is refused. Serve the forge at the root of its own host, such as `https://git.example.com/`. The example refuses the extra path segment by returning `none`. If your forge has nested groups, you cannot tell a group from a sub-path, so state the limit in your README.

### Report a write

A failed write must say what happened to the forge, so the caller knows whether a retry is safe:

| Outcome | Use it when |
| --- | --- |
| `applied` | You read the result back and it matches. Set `changed: false` if it already matched before you wrote. |
| `refused` | Nothing was written. The forge rejected the request, or you stopped before sending it. |
| `outcome_unknown` | You sent the write and got no clear answer. |
| `verification_failed` | The forge accepted the write, but the read-back disagrees or failed. Say what may remain in `leaveBehind`. |

A 5xx answer to a write is `outcome_unknown`, not `refused`: the forge may have applied it before it failed. If a failed write carries no outcome, the host reports `outcome_unknown`.

### Push to a pull request

`pr.push` brings `commit` from the local `checkout` to the pull request's head branch, in the repository your forge says it is in. Answer `applied` only when the pull request reads back at `commit`, and `changed: false` when it was there already.

- **Do not push from the checkout.** Its hooks, signing program and credential helpers would run with your token. Push from an empty repository of your own that borrows the checkout's objects.
- **Never force**, and never push twice. Refuse when the branch is not at `expectedHead`.
- **Finish within 100 seconds**, reads included. Archon stops the plugin 10 seconds later, and other operations after 30 seconds in all. When your own time runs out, answer `timeout` with the outcome you reached.
- **Say why the head cannot take a push**, with one of these kinds: `maintainer_edits_disabled`, `organization_fork`, `head_moved` or `head_branch_deleted`.

### Let worktree cleanup recognise merges

Cleanup asks your plugin before it removes a worktree. Only the first read is required:

| You declare | Cleanup uses it for | Without it |
|---|---|---|
| `pr.view` | The open pull request of a branch (a `head` selector). It keeps the worktree | Every worktree on your hosts is kept |
| `pr.of-commit` | Every pull request that contains a commit. An open one keeps the worktree, and a merged one whose head covers all local work proves the merge | Only Git proves a merge, so a squash merge stays when Git cannot find its content on the base. An open pull request from a branch of another name is not seen |
| `pr.view:any-head-repo` | A `head` selector without `headRepo`: the branch in any repository, forks included | Only pull requests from the project's own repository are found by branch |
| `pr.view:any-state` | The newest pull request of a branch in any state, asked only beside `pr.of-commit` | A closed one that your commit lookup leaves out is not found, which `--include-closed` needs |

`pr.of-commit` takes a full commit id. Answer `known` with every pull request, or an empty list, and `unknown_commit` when the forge does not have the commit. Read every page: if one fails, fail the read, because a shorter list can hide an open pull request. Return a pull request of another repository in a fork network with its own `repo`.

## Serve the process

Archon runs `<plugin> op <operation>` with one JSON request on stdin. Write one JSON response to stdout. Exit 0 for a success and 1 for a structured failure. Send diagnostics to stderr, without credentials: the host prints up to 1,000 characters of them on its own stderr, also when the operation succeeded, so write nothing there when all is well. An installed wake job discards its stderr, so return anything a caller must act on as a structured failure.

```ts title="src/main.ts"
#!/usr/bin/env bun
import { forgeRequestSchema } from '@archon/forge';
import { metadata } from './metadata';
import { handle } from './operations';

async function respond(value: unknown): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(`${JSON.stringify(value)}\n`, error => (error ? reject(error) : resolve()));
  });
}

if (process.argv[2] === 'metadata') {
  await respond(metadata);
} else {
  const request = forgeRequestSchema.parse(await Bun.stdin.json());
  const response = await handle(request, process.env.ARCHON_FORGE_TOKEN);
  await respond(response);
  process.exitCode = response.ok ? 0 : 1;
}
```

`respond` waits for the write to finish, so a large response is not cut off when the process exits.

Check both calls:

```sh
bun src/main.ts metadata
echo '{"operationId":"1","op":"resolve","remote":"git@forge.example.com:team/app.git"}' | bun src/main.ts op resolve
```

The second prints:

```json
{"operationId":"1","ok":true,"result":{"op":"resolve","value":{"kind":"resolved","forge":"example","repo":{"host":"forge.example.com","path":"team/app"},"plugin":{"name":"example","version":"0.1.0"}}}}
```

## Prove conformance

The suite calls your operation function and checks each answer with the same rules the host applies. You supply a fake forge and say what each case must report:

```ts title="conformance.test.ts"
import { expect, test } from 'bun:test';
import { pluginMetadataSchema } from '@archon/forge';
import { runForgeMutationConformance, runForgeReadConformance } from '@archon/forge/conformance';
import type { Check, Fetch, Pull } from './src/api';
import { metadata } from './src/metadata';
import { handle } from './src/operations';

const ref = (number: number) => ({
  repo: { host: 'forge.example.com', path: 'team/app' },
  number,
});

/** A fake Example Forge. The pull request number selects how it behaves. */
function fakeForge(): Fetch {
  const states = new Map<number, Pull['state']>([[3, 'merged']]);
  const checks: Check[] = [
    { id: '11', name: 'build', status: 'done', passed: true },
    { id: '12', name: 'test', status: 'running', passed: null },
  ];
  return async (url, init) => {
    const { pathname } = new URL(url);
    if (pathname === '/api/repos/team/app/commits/head-sha/checks') return Response.json(checks);
    const number = Number(/^\/api\/repos\/team\/app\/pulls\/(\d+)$/.exec(pathname)?.[1]);
    if (!number || number === 404) return new Response(null, { status: 404 });
    if (init?.method === 'PATCH') {
      if (number === 4) return new Response(null, { status: 403 });
      if (number === 5) throw new Error('connection reset');
      // Number 6 accepts the write and does not apply it.
      if (number !== 6) states.set(number, 'closed');
    }
    // Number 7 applies the write, then answers the read-back with a broken body.
    if (number === 7 && states.has(7)) return new Response('{');
    // Number 8 does the same with JSON of the wrong shape.
    if (number === 8 && states.has(8)) return Response.json({ state: 'closed', head: null });
    return Response.json({
      url: `https://forge.example.com/team/app/pulls/${number}`,
      state: states.get(number) ?? 'open',
      draft: false,
      head: { branch: 'feature', sha: 'head-sha', repo: 'team/app' },
      base: { branch: 'main', sha: 'base-sha' },
    } satisfies Pull);
  };
}

test('metadata matches the contract', () => {
  expect(pluginMetadataSchema.parse(metadata).name).toBe('example');
});

test('reads conform', async () => {
  const forge = fakeForge();
  expect(
    await runForgeReadConformance(request => handle(request, 'placeholder', forge), [
      {
        name: 'one green and one running check',
        request: { operationId: 'read-1', op: 'checks.state', ref: ref(1) },
        expected: {
          revision: 'head-sha',
          state: 'pending',
          units: [
            { kind: 'check', id: '11' },
            { kind: 'check', id: '12' },
          ],
        },
      },
    ])
  ).toEqual([]);
});

test('writes conform', async () => {
  const forge = fakeForge();
  const close = (number: number) => ({
    operationId: `close-${number}`,
    op: 'pr.close' as const,
    ref: ref(number),
  });
  expect(
    await runForgeMutationConformance(
      request => handle(request, 'placeholder', forge),
      pluginMetadataSchema.parse(metadata),
      [
        { name: 'open', request: close(1), expectedOutcome: 'applied' },
        { name: 'already closed', request: close(1), expectedOutcome: 'applied' },
        { name: 'merged', request: close(3), expectedOutcome: 'refused' },
        { name: 'forbidden', request: close(4), expectedOutcome: 'refused' },
        { name: 'missing', request: close(404), expectedOutcome: 'refused' },
        { name: 'answer lost', request: close(5), expectedOutcome: 'outcome_unknown' },
        { name: 'not applied', request: close(6), expectedOutcome: 'verification_failed' },
        { name: 'unreadable', request: close(7), expectedOutcome: 'verification_failed' },
        { name: 'wrong shape', request: close(8), expectedOutcome: 'verification_failed' },
      ]
    )
  ).toEqual([]);
});
```

```sh
bunx tsc -p .
bun test ./conformance.test.ts
```

Expect no output from `tsc` and `3 pass` from the tests. Give `bun test` the file path, or it also runs the tests inside `vendor/`.

Each runner returns a list of violations, and an empty list means the cases conform. `runForgeReadConformance` covers `checks.state` and `checks.commit`, including its `branch` form and, through a case's `settled`, the verdict `settledChecks` reaches, `runForgePrOfCommitConformance` covers `pr.of-commit`, and `runForgeMutationConformance` covers every write. For the `branch` form, give a case whose head also carries a run another trigger started, such as a hand dispatch or a push to another branch at the same commit, and expect only the checks of pushes to the branch: that run's checks are not the branch's state. Give another whose only run was cancelled, and expect none of its checks and `settled: null`: answer `runsCancelled: true` when some workflow's newest run on the commit was cancelled. Declare `checks.commit:since` only when you answer [`sinceCommit`](/reference/forge/). [`@archon/forge/conformance`](https://github.com/coleam00/Archon/blob/dev/packages/forge/src/conformance.ts) exports the runners for other operations. For a read without a runner, check the answer with `forgeResponseSchema` in your own test.

Add a case for every write you implement and for each outcome it can report.

## Executable protocol

The schemas in `@archon/forge/operations` are the authority. These are the rules a schema cannot show, for a plugin in any language:

- **Calls.** Archon runs `PLUGIN metadata` first, then `PLUGIN op <operation>` for each call. The request is one JSON document on stdin, the response one on stdout, in UTF-8. Diagnostics go to stderr. The protocol version is the integer 1.
- **Exit codes.** Exit 0 with a success response, exit 1 with a structured error. Anything else, malformed JSON, or an answer for another operation or target is a protocol failure.
- **Failed writes.** State the outcome under `mutation`. A write that failed without one, or whose result does not answer the request, becomes `outcome_unknown`.
- **Digests.** `bodyDigest` is the sha256 hex digest of the body the forge stored, read back after the write. It may differ from what was sent.
- **Aliases.** `remoteAliases` maps another `host[:port]` of a remote to its repository host, such as `ssh.github.com:443` to `github.com`. The same plugin must serve the canonical host, and aliases do not chain. An alias another plugin claims fails discovery.
- **Remedies.** `remedies` holds the text an operator sees for `unsupported_op` and `no_credential`.
- **Icon.** `display.icon` is an SVG in base64, at most 16,384 characters. It is drawn in one colour.
- **Limits.** Output is limited to 16 MiB. On a timeout, and when the plugin exits, Archon ends every process it started. No shell interprets the arguments, and on Windows the executable must be an `.exe`.

## Load it into Archon

Point Archon at the source while you develop. Add this to `~/.archon/config.yaml`, with absolute paths. `which bun` prints the first one:

```yaml
forge:
  plugins:
    - plugin: example
      command: /absolute/path/to/bun
      args: [--no-env-file, /absolute/path/to/archon-forge-example/src/main.ts]
```

`--no-env-file` stops Bun from loading the `.env` file of the project Archon runs in.

```sh
archon forge resolve --data '{"remote":"git@forge.example.com:team/app.git"}'
EXAMPLE_FORGE_TOKEN=placeholder archon forge check --json \
  --data '{"host":"forge.example.com","operations":["checks.state","pr.close"]}'
```

`resolve` answers `"kind": "resolved"`. `check` answers `"ok": true` with `"credentialSource": "EXAMPLE_FORGE_TOKEN"`. Without the variable it answers `no_credential` and names it. A `host` check does not contact the forge, so the placeholder passes. It proves that a credential was found, not that it works.

## Publish it

Put `archon-plugin.json` at the root of a public GitHub repository:

```json title="archon-plugin.json"
{
  "schemaVersion": 1,
  "kind": "forge",
  "name": "example-forge",
  "description": "Example Forge pull requests and checks.",
  "executable": "archon-forge-example"
}
```

Give an executable plugin a repository of its own. Without a tag, `archon plugin add` takes the latest release of the whole repository, and a release of another package there has no executable for your plugin.

### Build and release the executable

These steps are the same for forge, chat and provider plugins written for Bun. Replace `archon-forge-example` with the `executable` in your manifest.

Commit and push the source, any `vendor/` packages and the manifest, but not `node_modules/` or `dist/`. `archon plugin add` reads `archon-plugin.json` from the tagged commit, so build and release that same commit.

Compile one executable for each platform you support, in CI: the macOS ones on a macOS runner, the others on Linux. This builds the Linux x64 one:

```sh
bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
  --target=bun-linux-x64 src/main.ts --outfile dist/archon-forge-example-linux-x64
```

An asset is named `<executable>-<os>-<arch>`, with `linux`, `darwin` or `windows` and `x64` or `arm64`, and `.exe` at the end on Windows. Change `--target` to match, such as `bun-darwin-arm64`. The two `--no-compile-autoload` flags stop the executable from reading `.env` and `bunfig.toml` in the directory it starts in.

Write the checksums and create the release from the commit you built:

```sh
(cd dist && sha256sum archon-* > checksums.txt)
gh release create v0.1.0 --target "$(git rev-parse HEAD)" dist/*
```

`archon plugin check owner/repo` says which platforms can install it. Add the repository topic `archon-plugin` to be listed on [archon.diy/plugins](https://archon.diy/plugins/).

### Install the release

Remove the `forge.plugins` entry before you install the release. Archon refuses two plugins with the same name.

```sh
archon plugin add owner/repo@v0.1.0
```

`archon plugin add` checks the file against `checksums.txt` but does not run a forge plugin. Run the `archon forge check` command above to confirm the installed one loads.
