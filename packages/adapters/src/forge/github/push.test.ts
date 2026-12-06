import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as git from '@archon/git';
import { trackTempRoots } from '@archon/paths/test-utils';
import { forgeResponseSchema, type ForgeRequest } from '@archon/forge/operations';
import { json, pull } from './lifecycle-fixture';
import { handleGithubOperation } from './operations';

const repo = { host: 'github.com', path: 'archon/test' };
const ref = { repo, number: 7 };
const expectedHead = 'a'.repeat(40);
const commit = 'b'.repeat(40);
const movedHead = 'c'.repeat(40);
const token = 'ghp_push_secret_123';
const branch = 'feature/push';
const refspec = `${commit}^{commit}:refs/heads/${branch}`;
const request = {
  operationId: 'push',
  op: 'pr.push',
  ref,
  checkout: resolve('checkout'),
  commit,
  expectedHead,
} satisfies ForgeRequest;
const trackTempRoot = trackTempRoots();

function pushGitHub() {
  const state = {
    ...pull({ head: { ref: branch, sha: expectedHead, repo: { full_name: repo.path } } }),
    maintainer_can_modify: true as boolean | null,
  };
  const head = { revision: expectedHead as string | null };
  const permissions = { head: true as boolean | undefined, base: true as boolean | undefined };
  const status = { pull: 200, head: 200, base: 200, branch: 200 };
  const calls: string[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    expect(init?.method ?? 'GET').toBe('GET');
    const url = String(input);
    calls.push(url);
    if (url.endsWith('/pulls/7')) return json(state, status.pull);
    if (url.includes('/git/ref/heads/'))
      return head.revision === null
        ? json({}, 404)
        : json(
            { ref: `refs/heads/${state.head.ref}`, object: { type: 'commit', sha: head.revision } },
            status.branch
          );
    const path = url.split('/repos/')[1];
    if (path === state.head.repo?.full_name || path === repo.path) {
      const isHead = path === state.head.repo?.full_name;
      const push = isHead ? permissions.head : permissions.base;
      return json(
        {
          html_url: `https://github.com/${path}`,
          ...(push === undefined ? {} : { permissions: { push } }),
        },
        isHead ? status.head : status.base
      );
    }
    throw new Error(`Unexpected GitHub read: ${url}`);
  };
  return { state, head, permissions, status, calls, fetch };
}

let github: ReturnType<typeof pushGitHub>;
let exec: Mock<typeof git.execFileAsync>;

beforeEach(() => {
  github = pushGitHub();
  exec = spyOn(git, 'execFileAsync').mockImplementation(async (_command, args) => {
    if (args[0] === 'check-ref-format') return { stdout: `${args[2]}\n`, stderr: '' };
    if (args.includes('rev-parse')) return { stdout: `${commit}\n`, stderr: '' };
    if (args.includes('config')) return { stdout: '', stderr: '' };
    if (args.includes('push')) {
      github.state.head.sha = commit;
      github.head.revision = commit;
      return { stdout: ` \t${refspec}\t${expectedHead}..${commit}\n`, stderr: '' };
    }
    throw new Error(`Unexpected Git invocation: ${args.join(' ')}`);
  });
});

afterEach(() => exec.mockRestore());

async function run(input: typeof request = request) {
  const response = await handleGithubOperation(input, { token, fetch: github.fetch });
  expect(forgeResponseSchema.safeParse(response).success).toBe(true);
  return response;
}

function gitFailure(stdout = `!\t${refspec}\t[rejected] (non-fast-forward)\n`) {
  return new git.GitFailure(
    'unclassified',
    `push failed: ${token}`,
    Object.assign(new Error(`git failed with ${token}`), {
      code: 1,
      stdout,
      stderr: `remote diagnostic: ${token}`,
    })
  );
}

function refusePush(change?: () => void, stdout?: string) {
  const previous = exec.getMockImplementation()!;
  exec.mockImplementation(async (command, args, options) => {
    if (!args.includes('push')) return previous(command, args, options);
    change?.();
    throw gitFailure(stdout);
  });
}

describe('verified PR head pushes', () => {
  test.each([false, true])(
    'pushes an existing same-repository or fork head (fork: %s)',
    async fork => {
      if (fork) {
        github.state.head.repo = { full_name: 'contributor/test' };
        github.permissions.head = false;
      }
      expect(await run()).toMatchObject({
        ok: true,
        result: { op: 'pr.push', value: { changed: true, pr: { head_revision: commit } } },
      });
      const pushes = exec.mock.calls.filter(([, args]) => args.includes('push'));
      expect(pushes).toHaveLength(1);
      const [, args, options] = pushes[0]!;
      expect(args).toContain(`https://github.com/${fork ? 'contributor/test' : repo.path}.git`);
      expect(args).toContain('--porcelain');
      expect(args).toContain('--recurse-submodules=no');
      expect(args).toContain('core.hooksPath=');
      expect(args.at(-1)).toBe(refspec);
      expect(args).not.toContain('--force');
      expect(args).not.toContain('-f');
      expect(args.some(arg => arg.startsWith('--force') || arg.startsWith('+'))).toBe(false);
      expect(args.join('\0')).not.toContain(token);
      expect(options?.env?.ARCHON_GIT_PASSWORD).toBe(token);
      expect(options?.env?.GIT_TERMINAL_PROMPT).toBe('0');
      expect(github.calls.at(-1)).toContain('/pulls/7');
    }
  );

  test('a URL-delimiting head branch is read at its encoded ref endpoint', async () => {
    const headBranch = 'feature#push';
    const encodedRefspec = `${commit}^{commit}:refs/heads/${headBranch}`;
    github.state.head.ref = headBranch;
    exec.mockImplementation(async (_command, args) => {
      if (args[0] === 'check-ref-format') return { stdout: `${args[2]}\n`, stderr: '' };
      if (args.includes('rev-parse')) return { stdout: `${commit}\n`, stderr: '' };
      if (args.includes('config')) return { stdout: '', stderr: '' };
      if (args.includes('push')) {
        github.state.head.sha = commit;
        github.head.revision = commit;
        return { stdout: ` \t${encodedRefspec}\t${expectedHead}..${commit}\n`, stderr: '' };
      }
      throw new Error(`Unexpected Git invocation: ${args.join(' ')}`);
    });
    expect(await run()).toMatchObject({
      ok: true,
      result: { op: 'pr.push', value: { changed: true } },
    });
    const pushes = exec.mock.calls.filter(([, args]) => args.includes('push'));
    expect(pushes).toHaveLength(1);
    expect(pushes[0]![1].at(-1)).toBe(encodedRefspec);
    expect(github.calls.some(url => url.includes('/git/ref/heads/feature%23push'))).toBe(true);
  });

  test('an already-current PR is unchanged even when expectedHead is the previous head', async () => {
    github.state.head.sha = commit;
    expect(await run()).toMatchObject({ ok: true, result: { value: { changed: false } } });
    expect(exec).not.toHaveBeenCalled();
    expect(github.calls).toHaveLength(1);
  });

  test('a fork writer with direct permission need not have base-repository push permission', async () => {
    github.state.head.repo = { full_name: 'contributor/test' };
    github.permissions.base = false;
    expect(await run()).toMatchObject({ ok: true });
  });

  test('an absent permissions field is not treated as a refusal', async () => {
    github.permissions.head = undefined;
    expect(await run()).toMatchObject({ ok: true });
  });

  test('successful Git diagnostics do not enter the response', async () => {
    const previous = exec.getMockImplementation()!;
    exec.mockImplementation(async (command, args, options) => {
      const result = await previous(command, args, options);
      return args.includes('push') ? { stdout: token, stderr: token } : result;
    });
    const response = await run();
    expect(response).toMatchObject({ ok: true });
    expect(JSON.stringify(response)).not.toContain(token);
  });

  test.each([false, null])(
    'a fork without a maintainer edit grant is refused (%s)',
    async grant => {
      github.state.head.repo = { full_name: 'contributor/test' };
      github.state.maintainer_can_modify = grant;
      expect(await run()).toMatchObject({
        ok: false,
        error: { kind: 'maintainer_edits_disabled' },
        mutation: { outcome: 'refused' },
      });
      expect(exec.mock.calls.some(([, args]) => args.includes('push'))).toBe(false);
    }
  );

  test('same-repository pushes do not require the fork-only maintainer edit grant', async () => {
    github.state.maintainer_can_modify = false;
    expect(await run()).toMatchObject({ ok: true });
  });

  test('a PR that moved before the operation is refused without invoking Git', async () => {
    github.state.head.sha = movedHead;
    expect(await run()).toMatchObject({
      ok: false,
      error: { kind: 'head_moved' },
      mutation: { outcome: 'refused' },
    });
    expect(exec).not.toHaveBeenCalled();
  });

  test('the live branch detects a pre-write head move even if the PR read is stale', async () => {
    github.head.revision = movedHead;
    expect(await run()).toMatchObject({
      ok: false,
      error: { kind: 'head_moved' },
      mutation: { outcome: 'refused' },
    });
    expect(exec.mock.calls.some(([, args]) => args.includes('push'))).toBe(false);
  });

  test.each(['branch', 'repository'])(
    'a deleted head %s is refused before pushing',
    async deleted => {
      if (deleted === 'branch') github.head.revision = null;
      else github.state.head.repo = null;
      expect(await run()).toMatchObject({
        ok: false,
        error: { kind: 'head_branch_deleted' },
        mutation: { outcome: 'refused' },
      });
      expect(exec.mock.calls.some(([, args]) => args.includes('push'))).toBe(false);
    }
  );

  test.each([false, true])(
    'structured permission denial prevents pushing (fork: %s)',
    async fork => {
      if (fork) github.state.head.repo = { full_name: 'contributor/test' };
      github.permissions.head = false;
      github.permissions.base = false;
      expect(await run()).toMatchObject({
        ok: false,
        error: { kind: 'authorization' },
        mutation: { outcome: 'refused' },
      });
      expect(exec.mock.calls.some(([, args]) => args.includes('push'))).toBe(false);
    }
  );

  test.each([
    { status: 403, kind: 'authorization' },
    { status: 404, kind: 'not_found' },
  ])('a head repository read failure ($status) prevents a push', async ({ status, kind }) => {
    github.status.head = status;
    expect(await run()).toMatchObject({
      ok: false,
      error: { kind, status },
      mutation: { outcome: 'refused' },
    });
    expect(exec.mock.calls.some(([, args]) => args.includes('push'))).toBe(false);
  });

  test('a missing local commit is refused with redacted Git evidence', async () => {
    const previous = exec.getMockImplementation()!;
    exec.mockImplementation(async (command, args, options) => {
      if (args.includes('rev-parse')) throw gitFailure('');
      return previous(command, args, options);
    });
    const response = await run();
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'invalid_request' },
      mutation: { outcome: 'refused' },
    });
    expect(JSON.stringify(response)).not.toContain(token);
    expect(exec.mock.calls.some(([, args]) => args.includes('push'))).toBe(false);
  });

  test('a non-commit object cannot silently resolve to another commit', async () => {
    const previous = exec.getMockImplementation()!;
    exec.mockImplementation(async (command, args, options) =>
      args.includes('rev-parse')
        ? { stdout: `${movedHead}\n`, stderr: '' }
        : previous(command, args, options)
    );
    expect(await run()).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
    expect(exec.mock.calls.some(([, args]) => args.includes('push'))).toBe(false);
  });

  test('an invalid branch never reaches the push command', async () => {
    github.state.head.ref = '-invalid';
    expect(await run()).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
    expect(exec.mock.calls.some(([, args]) => args.includes('push'))).toBe(false);
  });
});

describe('push rejection and uncertainty', () => {
  test.each([
    {
      name: 'head move',
      kind: 'head_moved',
      change: () => {
        github.state.head.sha = movedHead;
      },
    },
    {
      name: 'branch deletion',
      kind: 'head_branch_deleted',
      change: () => {
        github.head.revision = null;
      },
    },
    {
      name: 'lost permission',
      kind: 'authorization',
      change: () => {
        github.permissions.head = false;
      },
    },
    { name: 'non-fast-forward', kind: 'conflict', change: () => {} },
  ])('classifies a rejected $name from structured read-back', async ({ change, kind }) => {
    refusePush(change);
    const response = await run();
    expect(response).toMatchObject({
      ok: false,
      error: { kind },
      mutation: { outcome: 'refused' },
    });
    expect(JSON.stringify(response)).not.toContain(token);
    expect(exec.mock.calls.filter(([, args]) => args.includes('push'))).toHaveLength(1);
  });

  test('a revoked fork maintainer edit grant is reported after explicit rejection', async () => {
    github.state.head.repo = { full_name: 'contributor/test' };
    github.permissions.head = false;
    refusePush(() => {
      github.state.maintainer_can_modify = false;
    });
    expect(await run()).toMatchObject({
      ok: false,
      error: { kind: 'maintainer_edits_disabled' },
      mutation: { outcome: 'refused' },
    });
  });

  test('a remote rejection is definitive without classifying its human reason', async () => {
    refusePush(undefined, `!\t${refspec}\t[remote rejected] (${token})\n`);
    const response = await run();
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'conflict' },
      mutation: { outcome: 'refused' },
    });
    expect(JSON.stringify(response)).not.toContain(token);
  });

  test.each([
    '',
    `!\t${refspec}\t[remote failure] (remote failed to report status)\n`,
    `!\t${commit}:refs/heads/other\t[rejected] (non-fast-forward)\n`,
  ])('lost or non-target status is unknown, never inferred from error prose', async stdout => {
    refusePush(() => {
      github.state.head.sha = commit;
    }, stdout);
    const response = await run();
    expect(response).toMatchObject({ ok: false, mutation: { outcome: 'outcome_unknown' } });
    expect(JSON.stringify(response)).not.toContain(token);
    expect(exec.mock.calls.filter(([, args]) => args.includes('push'))).toHaveLength(1);
    // An unknown outcome is not classified: only the preflight read of the pull request happened.
    expect(github.calls.filter(url => url.endsWith('/pulls/7'))).toHaveLength(1);
  });

  test('a timed-out push is unknown and is never retried', async () => {
    const previous = exec.getMockImplementation()!;
    exec.mockImplementation(async (command, args, options) => {
      if (!args.includes('push')) return previous(command, args, options);
      throw new git.GitFailure('timeout', token);
    });
    const response = await run();
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'timeout' },
      mutation: { outcome: 'outcome_unknown' },
    });
    expect(JSON.stringify(response)).not.toContain(token);
    expect(exec.mock.calls.filter(([, args]) => args.includes('push'))).toHaveLength(1);
  });

  test('a rejected push remains a refusal when its classification read fails', async () => {
    refusePush(() => {
      github.status.pull = 503;
    });
    expect(await run()).toMatchObject({
      ok: false,
      error: { kind: 'unavailable' },
      mutation: { outcome: 'refused' },
    });
  });

  test('acknowledged pushes with a read-back mismatch carry observed evidence', async () => {
    const previous = exec.getMockImplementation()!;
    exec.mockImplementation(async (command, args, options) => {
      const result = await previous(command, args, options);
      if (args.includes('push')) github.state.head.sha = movedHead;
      return result;
    });
    expect(await run()).toMatchObject({
      ok: false,
      error: { kind: 'invalid_response' },
      mutation: {
        outcome: 'verification_failed',
        observed: { head_revision: movedHead },
        leaveBehind: expect.any(String),
      },
    });
  });

  test('acknowledged pushes with an unreadable PR are unverified, not safe to retry', async () => {
    const previous = exec.getMockImplementation()!;
    exec.mockImplementation(async (command, args, options) => {
      const result = await previous(command, args, options);
      if (args.includes('push')) github.status.pull = 503;
      return result;
    });
    expect(await run()).toMatchObject({
      ok: false,
      error: { kind: 'unavailable' },
      mutation: { outcome: 'verification_failed', leaveBehind: expect.any(String) },
    });
  });
});

/** A scratch checkout and bare remote, with real Git running behind the adapter's invocations. */
async function scratchGit() {
  exec.mockRestore();
  const real = git.execFileAsync;
  const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-pr-push-')));
  const checkout = join(root, 'checkout');
  const remote = join(root, 'remote.git');
  await real('git', ['init', '-q', checkout]);
  await real('git', ['init', '-q', '--bare', remote]);
  const inDirectory =
    (directory: string) =>
    async (...args: string[]) =>
      (
        await real('git', [
          '-C',
          directory,
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.com',
          ...args,
        ])
      ).stdout.trim();
  const branches = async (repository: string) =>
    (
      await real('git', [
        '--git-dir',
        repository,
        'for-each-ref',
        '--format=%(refname) %(objectname)',
        'refs/heads',
      ])
    ).stdout.trim();
  return { root, checkout, remote, local: inDirectory(checkout), inDirectory, real, branches };
}

/** The adapter's canonical destination URL, answered by the scratch remote. */
function scratchPushes(
  { real, remote }: Awaited<ReturnType<typeof scratchGit>>,
  onPush: (env: NodeJS.ProcessEnv | undefined) => void
) {
  exec = spyOn(git, 'execFileAsync').mockImplementation(async (command, args, options) => {
    const actual = args.map(arg => (arg === `https://github.com/${repo.path}.git` ? remote : arg));
    if (args.includes('push')) onPush(options?.env);
    return real(command, actual, options);
  });
}

test('real ordinary Git pushes succeed and refuse divergent history on a scratch remote', async () => {
  const fixture = await scratchGit();
  const { root, checkout, remote, local, real, branches } = fixture;
  await local('-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-qm', 'initial');
  const initial = await local('rev-parse', 'HEAD');
  const tree = await local('rev-parse', 'HEAD^{tree}');
  const candidate = await local('commit-tree', tree, '-p', initial, '-m', 'candidate');
  const divergent = await local('commit-tree', tree, '-p', initial, '-m', 'divergent');
  await local('push', '--porcelain', remote, `${initial}:refs/heads/${branch}`);
  await local('config', 'push.followTags', 'true');
  await local('-c', 'tag.gpgSign=false', 'tag', '-a', 'local-only', candidate, '-m', 'local tag');
  // An unrelated remote and a pre-push hook the push must neither change nor run.
  const unrelated = join(root, 'unrelated.git');
  await real('git', ['init', '-q', '--bare', unrelated]);
  await local('remote', 'add', 'unrelated', unrelated);
  const hookMarker = join(root, 'pre-push-ran');
  await writeFile(
    join(checkout, '.git', 'hooks', 'pre-push'),
    `#!/bin/sh\nprintf '%s' "\${ARCHON_GIT_PASSWORD:-unset}" > "${hookMarker}"\n`,
    { mode: 0o755 }
  );
  const branchesBefore = await branches(remote);
  const remotesBefore = await local('config', '--get-regexp', '^remote\\.');
  github.state.head.sha = initial;
  github.head.revision = initial;
  const pushed: (NodeJS.ProcessEnv | undefined)[] = [];
  scratchPushes(fixture, env => {
    pushed.push(env);
    github.state.head.sha = candidate;
    github.head.revision = candidate;
  });
  expect(
    await run({ ...request, checkout, commit: 'd'.repeat(40), expectedHead: initial })
  ).toMatchObject({
    ok: false,
    error: { kind: 'invalid_request' },
    mutation: { outcome: 'refused' },
  });
  const tagObject = await local('rev-parse', 'local-only');
  expect(
    await run({ ...request, checkout, commit: tagObject, expectedHead: initial })
  ).toMatchObject({
    ok: false,
    error: { kind: 'invalid_request' },
    mutation: { outcome: 'refused' },
  });
  expect(
    await run({ ...request, checkout, commit: candidate, expectedHead: initial })
  ).toMatchObject({ ok: true });
  expect(
    await run({ ...request, checkout, commit: divergent, expectedHead: candidate })
  ).toMatchObject({
    ok: false,
    error: { kind: 'conflict' },
    mutation: { outcome: 'refused' },
  });
  expect(
    (await real('git', ['--git-dir', remote, 'rev-parse', `refs/heads/${branch}`])).stdout.trim()
  ).toBe(candidate);
  expect((await real('git', ['--git-dir', remote, 'tag', '--list'])).stdout.trim()).toBe('');
  // Only the intended branch changed, no remote configuration did, and no hook saw the credential
  // the push carried.
  expect(branchesBefore).toBe(`refs/heads/${branch} ${initial}`);
  expect(await branches(remote)).toBe(`refs/heads/${branch} ${candidate}`);
  expect(await local('config', '--get-regexp', '^remote\\.')).toBe(remotesBefore);
  expect(pushed).toHaveLength(2);
  expect(pushed.every(env => env?.ARCHON_GIT_PASSWORD === token)).toBe(true);
  expect(existsSync(hookMarker)).toBe(false);
});

test('a push publishes the commit it validated when a local ref is named after its object id', async () => {
  const fixture = await scratchGit();
  const { checkout, remote, local, branches } = fixture;
  await local('-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-qm', 'initial');
  const initial = await local('rev-parse', 'HEAD');
  const tree = await local('rev-parse', 'HEAD^{tree}');
  const candidate = await local('commit-tree', tree, '-p', initial, '-m', 'candidate');
  const decoy = await local('commit-tree', tree, '-p', initial, '-m', 'decoy');
  await local('push', '--porcelain', remote, `${initial}:refs/heads/${branch}`);
  // A ref named after the requested object id, pointing at a commit the preflight never read.
  await local('branch', candidate, decoy);
  github.state.head.sha = initial;
  github.head.revision = initial;
  scratchPushes(fixture, () => {
    github.state.head.sha = candidate;
    github.head.revision = candidate;
  });
  expect(
    await run({ ...request, checkout, commit: candidate, expectedHead: initial })
  ).toMatchObject({ ok: true, result: { value: { changed: true } } });
  expect(await branches(remote)).toBe(`refs/heads/${branch} ${candidate}`);
});

test('a checkout configured to sign pushes never runs its signer with the credential', async () => {
  const fixture = await scratchGit();
  const { root, checkout, remote, local, real, branches } = fixture;
  const marker = join(root, 'signer-ran');
  const signer = join(root, 'fake-signer');
  await writeFile(
    signer,
    `#!/bin/sh\nprintf '%s' "\${ARCHON_GIT_PASSWORD:+present}" > "${marker}"\nexit 1\n`,
    { mode: 0o755 }
  );
  await real('git', ['--git-dir', remote, 'config', 'receive.certNonceSeed', 'seed']);
  await local('-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-qm', 'initial');
  const initial = await local('rev-parse', 'HEAD');
  const tree = await local('rev-parse', 'HEAD^{tree}');
  const candidate = await local('commit-tree', tree, '-p', initial, '-m', 'candidate');
  await local('push', '--porcelain', remote, `${initial}:refs/heads/${branch}`);
  await local('config', 'push.gpgSign', 'true');
  await local('config', 'gpg.program', signer);
  await local('config', 'user.signingkey', 'ARCHONTEST');
  github.state.head.sha = initial;
  github.head.revision = initial;
  scratchPushes(fixture, () => {
    github.state.head.sha = candidate;
    github.head.revision = candidate;
  });
  expect(
    await run({ ...request, checkout, commit: candidate, expectedHead: initial })
  ).toMatchObject({ ok: true, result: { value: { changed: true } } });
  expect(existsSync(marker)).toBe(false);
  expect(await branches(remote)).toBe(`refs/heads/${branch} ${candidate}`);
});

test('a real push never publishes a submodule commit the pushed head references', async () => {
  const fixture = await scratchGit();
  const { root, checkout, remote, local, real, branches, inDirectory } = fixture;
  const subSource = join(root, 'sub-source');
  const subRemote = join(root, 'sub-remote.git');
  await real('git', ['init', '-q', subSource]);
  await real('git', ['init', '-q', '--bare', subRemote]);
  const inSource = inDirectory(subSource);
  await inSource('commit', '--allow-empty', '-qm', 'published');
  const published = await inSource('rev-parse', 'HEAD');
  await real('git', ['-C', subSource, 'push', '-q', subRemote, `${published}:refs/heads/main`]);
  await real('git', ['--git-dir', subRemote, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
  await local('-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-qm', 'initial');
  const initial = await local('rev-parse', 'HEAD');
  await local('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subRemote, 'sub');
  const inSubmodule = inDirectory(join(checkout, 'sub'));
  await inSubmodule('commit', '--allow-empty', '-qm', 'unpublished');
  const unpublished = await inSubmodule('rev-parse', 'HEAD');
  await local('add', 'sub');
  await local('-c', 'commit.gpgSign=false', 'commit', '-qm', 'references an unpublished submodule');
  const candidate = await local('rev-parse', 'HEAD');
  await local('config', 'push.recurseSubmodules', 'on-demand');
  await local('push', '--porcelain', remote, `${initial}:refs/heads/${branch}`);
  const subBranchesBefore = await branches(subRemote);
  github.state.head.sha = initial;
  github.head.revision = initial;
  scratchPushes(fixture, () => {
    github.state.head.sha = candidate;
    github.head.revision = candidate;
  });
  expect(
    await run({ ...request, checkout, commit: candidate, expectedHead: initial })
  ).toMatchObject({ ok: true, result: { value: { changed: true } } });
  expect(unpublished).not.toBe(published);
  expect(await branches(subRemote)).toBe(subBranchesBefore);
  expect(await branches(remote)).toBe(`refs/heads/${branch} ${candidate}`);
});

test('a checkout that rewrites the destination URL is refused before anything is written', async () => {
  const fixture = await scratchGit();
  const { root, checkout, remote, local, real, branches } = fixture;
  const other = join(root, 'other.git');
  await real('git', ['init', '-q', '--bare', other]);
  await local('-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-qm', 'initial');
  const initial = await local('rev-parse', 'HEAD');
  const tree = await local('rev-parse', 'HEAD^{tree}');
  const candidate = await local('commit-tree', tree, '-p', initial, '-m', 'candidate');
  await local('push', '--porcelain', remote, `${initial}:refs/heads/${branch}`);
  await local('config', `url.${other}.pushInsteadOf`, `https://github.com/${repo.path}.git`);
  github.state.head.sha = initial;
  github.head.revision = initial;
  scratchPushes(fixture, () => {
    throw new Error('The push must not run');
  });
  const response = await run({ ...request, checkout, commit: candidate, expectedHead: initial });
  expect(response).toMatchObject({
    ok: false,
    error: { kind: 'invalid_request' },
    mutation: { outcome: 'refused' },
  });
  expect(JSON.stringify(response)).toContain(other);
  expect(await branches(other)).toBe('');
  expect(await branches(remote)).toBe(`refs/heads/${branch} ${initial}`);
});

test('a rewrite destination that carries credentials is refused without exposing them', async () => {
  const fixture = await scratchGit();
  const { root, checkout, remote, local, real, branches } = fixture;
  const other = join(root, 'other.git');
  await real('git', ['init', '-q', '--bare', other]);
  await local('-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-qm', 'initial');
  const initial = await local('rev-parse', 'HEAD');
  const tree = await local('rev-parse', 'HEAD^{tree}');
  const candidate = await local('commit-tree', tree, '-p', initial, '-m', 'candidate');
  await local('push', '--porcelain', remote, `${initial}:refs/heads/${branch}`);
  await local(
    'config',
    'url.https://push-user:push-secret@mirror.example/.pushInsteadOf',
    `https://github.com/${repo.path}.git`
  );
  github.state.head.sha = initial;
  github.head.revision = initial;
  scratchPushes(fixture, () => {
    throw new Error('The push must not run');
  });
  const response = await run({ ...request, checkout, commit: candidate, expectedHead: initial });
  expect(response).toMatchObject({
    ok: false,
    error: { kind: 'invalid_request' },
    mutation: { outcome: 'refused' },
  });
  const serialized = JSON.stringify(response);
  expect(serialized).toContain('mirror.example');
  expect(serialized).not.toContain('push-secret');
  expect(serialized).not.toContain('push-user');
  expect(await branches(other)).toBe('');
  expect(await branches(remote)).toBe(`refs/heads/${branch} ${initial}`);
});

test('a GitHub read that never answers fails within its own bound and never reaches the write', async () => {
  const { pushPullRequest } = await import('./push');
  const phases: string[] = [];
  const started = Date.now();
  await expect(
    pushPullRequest(
      request,
      () => new Promise<Response>(() => {}),
      token,
      phase => phases.push(phase),
      { preflightMs: 20, aftermathMs: 20, localReadMs: 20 }
    )
  ).rejects.toThrow('The GitHub reads before the push timed out');
  expect(Date.now() - started).toBeLessThan(5_000);
  expect(phases).toEqual([]);
  expect(exec.mock.calls.some(([, args]) => (args as string[]).includes('push'))).toBe(false);
});

test('a read that never answers is cancelled at its phase deadline, not left running', async () => {
  const { pushPullRequest } = await import('./push');
  const sockets = new Set<Socket>();
  let accepted = 0;
  let handed: AbortSignal | undefined;
  let clientRead: Promise<string> | undefined;
  // A server that accepts the request and never answers it, so only the client can end the read.
  const server = createServer(socket => {
    accepted += 1;
    sockets.add(socket);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  try {
    const phases: string[] = [];
    await expect(
      pushPullRequest(
        request,
        // `Bun.fetch` rather than the ambient `fetch`, which this package's preload blocks.
        (input, init) => {
          handed = init?.signal ?? undefined;
          const read = Bun.fetch(
            `http://127.0.0.1:${String(port)}${new URL(String(input)).pathname}`,
            init
          );
          // Watched here rather than on the server socket: Bun keeps an aborted connection in its
          // pool, so that socket stays open on 1.4.5 even though the read itself has ended.
          clientRead = read.then(
            () => 'answered',
            (error: unknown) => `ended: ${(error as Error)?.name ?? String(error)}`
          );
          return read;
        },
        token,
        phase => phases.push(phase),
        // A budget that expires before the connection is established leaves no read to cancel;
        // this one outlasts a loaded runner's connect.
        { preflightMs: 2_000, aftermathMs: 2_000, localReadMs: 2_000 }
      )
    ).rejects.toMatchObject({ detail: { kind: 'unavailable' } });
    expect(phases).toEqual([]);
    // The deadline cancelled a request that was really in flight, not a connect that never happened.
    expect(accepted).toBeGreaterThan(0);
    expect(handed?.aborted).toBe(true);
    // The read itself ended. This server never answers, so only the abort can end it.
    expect(
      await Promise.race([
        clientRead ?? Promise.resolve('never started'),
        new Promise<'still running'>(resolve => setTimeout(() => resolve('still running'), 2_000)),
      ])
    ).toMatch(/^ended: /);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise(done => server.close(done));
  }
});

test('the branch-name check runs under the same local-read budget as the other reads', async () => {
  const { pushPullRequest } = await import('./push');
  const response = await pushPullRequest(request, github.fetch, token, () => {}, {
    preflightMs: 5_000,
    aftermathMs: 5_000,
    localReadMs: 1234,
  });
  expect(response.ok).toBe(true);
  const branchCheck = exec.mock.calls.find(
    ([, args]) => (args as string[])[0] === 'check-ref-format'
  );
  expect(branchCheck?.[2]).toMatchObject({ timeout: 1234 });
});
