import { afterEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ForgeError, type ForgeOperations } from 'archon:script';
import { findRemote, remoteFor, workflowRepo } from '../../workflows/sdlc/.shared/remote';
import { installFakeForge, type TrackerFake } from './fixtures/fake-forge';
import { trackTempRoots } from './temp-roots';

type Repo = ForgeOperations['repo.labels.list']['request']['repo'];
const repo: Repo = { host: 'canonical.example:8443', path: 'registered/project' };
const githubRepo: Repo = { host: 'github.com', path: 'owner/repo' };
const nativeSpawn = Bun.spawnSync;
const originalCwd = process.cwd();
const originalHost = process.env.INPUTS_REPO_HOST;
const originalPath = process.env.INPUTS_REPO_PATH;

afterEach(() => {
  Object.defineProperty(Bun, 'spawnSync', { value: nativeSpawn });
  process.chdir(originalCwd);
  if (originalHost === undefined) delete process.env.INPUTS_REPO_HOST;
  else process.env.INPUTS_REPO_HOST = originalHost;
  if (originalPath === undefined) delete process.env.INPUTS_REPO_PATH;
  else process.env.INPUTS_REPO_PATH = originalPath;
});

const track = trackTempRoots();

function checkout(remotes: Readonly<Record<string, readonly string[]>>, fake: TrackerFake) {
  const root = track(mkdtempSync(join(tmpdir(), 'archon-pack-remote-')));
  const git = (...args: string[]): void => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  git('init', '-q');
  for (const [name, urls] of Object.entries(remotes)) {
    for (const url of urls) git('config', '--add', `remote.${name}.url`, url);
  }
  const logs = { forge: join(root, 'forge.log'), requests: join(root, 'forge-requests'), side: join(root, 'forge-side') };
  installFakeForge(fake, logs);
  process.env.INPUTS_REPO_HOST = '';
  process.env.INPUTS_REPO_PATH = '';
  process.chdir(root);
  return logs;
}

test.each([
  ['https://github.com/owner/repo.git', 'https://github.com/owner/repo.git', githubRepo],
  ['git@github.com:owner/repo.git', 'git@github.com:owner/repo.git', githubRepo],
  ['ssh://git@github.com/owner/repo.git', 'ssh://github.com/owner/repo.git', githubRepo],
  ['git@ssh.github.com:owner/repo.git', 'git@ssh.github.com:owner/repo.git', githubRepo],
  ['git@SSH.GitHub.COM:owner/repo.git', 'git@SSH.GitHub.COM:owner/repo.git', githubRepo],
  ['ssh://git@SSH.GitHub.COM:443/owner/repo.git', 'ssh://SSH.GitHub.COM:443/owner/repo.git', githubRepo],
  ['https://ghes.example:8443/owner/repo.git', 'https://ghes.example:8443/owner/repo.git', { host: 'ghes.example:8443', path: 'owner/repo' }],
  ['https://ghes.example:443/owner/repo.git', 'https://ghes.example:443/owner/repo.git', { host: 'ghes.example:443', path: 'owner/repo', hostClaim: true }],
  ['https://forge.example/owner/repo.git', 'https://forge.example/owner/repo.git', repo],
] as const)('remote consumers use the forge identity, not a parser, for %s', (remote, submitted, resolved) => {
  const logs = checkout({ arbitrary: [remote] }, { remoteRepos: { [submitted]: resolved } });
  expect(workflowRepo()).toEqual(resolved);
  expect(JSON.parse(readFileSync(logs.requests, 'utf8').trim())).toEqual({ remote: submitted });
  expect(findRemote(resolved)).toBe('arbitrary');
  expect(remoteFor({ host: resolved.host.toUpperCase(), path: resolved.path.toUpperCase() })).toBe('arbitrary');
  expect(readFileSync(logs.requests, 'utf8').trim().split('\n')).toHaveLength(3);
});

test.each([
  ['https://username-secret:password-secret@transport.example:8443/owner/repo.git', 'https://transport.example:8443/owner/repo.git'],
  ['https://encoded%40username-secret:password%2Dsecret@transport.example/owner/repo.git', 'https://transport.example/owner/repo.git'],
  ['ssh://git:password-secret@ssh.github.com:443/owner/repo.git', 'ssh://ssh.github.com:443/owner/repo.git'],
])('redacts transport userinfo before the request file is written for %s', (remote, redacted) => {
  const logs = checkout({ origin: [remote] }, { remoteRepos: { [redacted]: repo } });
  expect(workflowRepo()).toEqual(repo);
  expect(findRemote(repo)).toBe('origin');
  const requests = readFileSync(logs.requests, 'utf8');
  expect(requests.trim().split('\n').map(line => JSON.parse(line))).toEqual([{ remote: redacted }, { remote: redacted }]);
  expect(requests + readFileSync(logs.forge, 'utf8')).not.toContain('password');
  expect(requests).not.toContain('username');
});

test('resolves only the chosen remote for the workflow, and every URL to find one by repository', () => {
  const first = 'https://transport.example/first.git';
  const second = 'https://transport.example/second.git';
  const other = 'https://unknown.example/owner/repo.git';
  const logs = checkout({ origin: [first, second], other: [other] }, {
    remoteRepos: { [first]: repo, [second]: { host: 'other.example', path: 'team/repo' }, [other]: null },
  });
  // The workflow works on the first URL git fetches from, and never asks about another remote.
  expect(workflowRepo()).toEqual(repo);
  expect(readFileSync(logs.requests, 'utf8').trim().split('\n').map(line => JSON.parse(line))).toEqual([
    { remote: first },
  ]);
  expect(findRemote({ host: 'other.example', path: 'team/repo' })).toBe('origin');
  expect(readFileSync(logs.requests, 'utf8').trim().split('\n').map(line => JSON.parse(line))).toEqual([
    { remote: first }, { remote: first }, { remote: second }, { remote: other },
  ]);
});

test('multiple URLs for one remote are not multiple remote names, but duplicate repositories are ambiguous', () => {
  const first = 'https://forge.example/owner/repo.git';
  const second = 'git@ssh.forge.example:owner/repo.git';
  checkout({ arbitrary: [first, second] }, { remoteRepos: { [first]: repo, [second]: repo } });
  expect(workflowRepo()).toEqual(repo);
  expect(remoteFor(repo)).toBe('arbitrary');
  const added = spawnSync('git', ['config', '--add', 'remote.mirror.url', first], { encoding: 'utf8' });
  expect(added.status).toBe(0);
  expect(() => findRemote(repo)).toThrow();
  expect(() => remoteFor(repo)).toThrow();
  expect(() => workflowRepo()).toThrow();
});

test.each(['/srv/git/repo.git', 'C:\\repos\\repo', 'https://unknown.example/owner/repo.git'])(
  'local and unresolved remotes remain none: %s', remote => {
    checkout({ origin: [remote] }, { remoteRepos: {} });
    expect(findRemote(repo)).toBeUndefined();
    expect(() => remoteFor(repo)).toThrow();
    expect(() => workflowRepo()).toThrow();
  }
);

test('explicit workflow inputs win and partial or missing inputs refuse', () => {
  checkout({}, { remoteRepos: {} });
  expect(() => workflowRepo()).toThrow();
  process.env.INPUTS_REPO_HOST = repo.host;
  expect(() => workflowRepo()).toThrow();
  process.env.INPUTS_REPO_PATH = repo.path;
  expect(workflowRepo()).toEqual(repo);
});

test('forge failures propagate without exposing credentials in requests or diagnostics', () => {
  const logs = checkout({ origin: ['https://username-secret:password-secret@forge.example/owner/repo.git'] }, {
    fail: { resolve: { operationId: 'failure', ok: false, error: { kind: 'process_failed', message: 'plugin unavailable' } } },
  });
  for (const operation of [workflowRepo, () => findRemote(repo), () => remoteFor(repo)]) {
    let failure: unknown;
    try {
      operation();
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ForgeError);
    expect(String(failure)).not.toContain('secret');
  }
  expect(readFileSync(logs.requests, 'utf8') + readFileSync(logs.forge, 'utf8')).not.toContain('secret');
});
