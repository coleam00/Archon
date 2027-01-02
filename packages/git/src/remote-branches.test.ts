/**
 * The remote branch reads against a real bare remote. Each read names the one ref it
 * needs, only an exact ref counts (an `ls-remote` pattern also matches the tail of a
 * longer ref), and a read stopped by its deadline says which deadline stopped it. What
 * the server sends for a landing check is proven through the landing caller, in
 * `packages/core/src/workflows/item-landing.test.ts`.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { getDefaultBranch } from './branch';
import { RemoteUnreadableError } from './errors';
import * as exec from './exec';
import { inspectRemoteBranch, inspectRemoteDefaultBranch } from './remote-branches';
import { fetchBranch } from './repo';
import { toBranchName, toRepoPath } from './types';

const trackTempRoot = trackTempRoots();

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(['git', '-c', 'user.email=t@e.com', '-c', 'user.name=T', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (result.exitCode !== 0)
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

/** A clone whose `origin` has `main`, `foo` and `x/refs/heads/bar`, but no `bar`. */
function cloneWithRemote(): { root: string; local: string; remote: string } {
  const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'remote-branches-')));
  const remote = join(root, 'remote.git');
  const local = join(root, 'local');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(root, 'init', '-q', '-b', 'main', local);
  writeFileSync(join(local, 'base.txt'), 'base\n');
  git(local, 'add', 'base.txt');
  git(local, 'commit', '-q', '-m', 'base');
  git(local, 'remote', 'add', 'origin', remote);
  git(local, 'push', '-q', 'origin', 'main', 'main:foo', 'main:x/refs/heads/bar');
  return { root, local, remote };
}

describe('remote branch reads', () => {
  const execSpy = spyOn(exec, 'execFileAsync');
  afterEach(() => execSpy.mockClear());
  const lsRemoteArgs = (): string[][] =>
    execSpy.mock.calls.map(([, args]) => args).filter(args => args.includes('ls-remote'));
  const target = (local: string) =>
    ({ kind: 'local', repoPath: toRepoPath(local), remote: 'origin' }) as const;

  test('a branch read asks for that one ref and matches it exactly', async () => {
    const { local } = cloneWithRemote();
    expect(await inspectRemoteBranch(target(local), 'foo')).toEqual({
      status: 'available',
      exists: true,
    });
    // The `refs/heads/bar` pattern returns `refs/heads/x/refs/heads/bar`, which is not `bar`.
    expect(await inspectRemoteBranch(target(local), 'bar')).toEqual({
      status: 'available',
      exists: false,
    });
    const reads = lsRemoteArgs();
    expect(reads[0]?.slice(-2)).toEqual(['origin', 'refs/heads/foo']);
    expect(reads.flat()).not.toContain('refs/heads/*');
  });

  test('the default read asks for HEAD only and follows a renamed default', async () => {
    const { local, remote } = cloneWithRemote();
    expect(await inspectRemoteDefaultBranch(target(local))).toEqual({
      status: 'available',
      defaultBranch: toBranchName('main'),
    });
    git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/foo');
    expect(await inspectRemoteDefaultBranch(target(local))).toEqual({
      status: 'available',
      defaultBranch: toBranchName('foo'),
    });
    for (const args of lsRemoteArgs()) expect(args.slice(-2)).toEqual(['origin', 'HEAD']);
  });

  test('the default branch is the advertised one, not a stale cached remote HEAD', async () => {
    const { local } = cloneWithRemote();
    git(local, 'fetch', '-q', 'origin');
    git(local, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/foo');
    expect(await getDefaultBranch(toRepoPath(local))).toBe(toBranchName('main'));
  });

  test('a read stopped by its deadline reports that deadline', async () => {
    const { root, local } = cloneWithRemote();
    // An upload-pack that holds git's pipe open without answering. Its stderr, which would
    // otherwise be this process's pipe, is detached so the kill ends the read.
    const stall = join(root, 'stall.sh');
    writeFileSync(stall, '#!/bin/sh\nexec sleep 3 2>/dev/null\n');
    chmodSync(stall, 0o755);
    // Git runs this value through a shell, so a path with a space must be quoted.
    git(local, 'config', 'remote.origin.uploadpack', `'${stall}'`);
    const started = performance.now();
    const read = await inspectRemoteBranch(target(local), 'main', { timeoutMs: 300 });
    expect(performance.now() - started).toBeLessThan(2500);
    expect(read.status).toBe('unavailable');
    if (read.status === 'unavailable') expect(read.evidence).toContain('timed out after 0.3s');
  });

  test('an unreadable remote is unavailable, not a missing branch', async () => {
    const { local } = cloneWithRemote();
    git(local, 'remote', 'set-url', 'origin', join(local, 'missing.git'));
    const read = await inspectRemoteBranch(target(local), 'foo');
    expect(read.status).toBe('unavailable');
    if (read.status === 'unavailable') expect(read.evidence).toContain('exited with code 128');
  });

  test('a local repository git cannot read is an error, not an unavailable remote', async () => {
    const { local } = cloneWithRemote();
    writeFileSync(join(local, '.git', 'HEAD'), 'corrupt\n');
    await expect(inspectRemoteBranch(target(local), 'foo')).rejects.toThrow('rev-parse --git-dir');
  });

  test("a fetch from an unreadable remote says so, with the fetch's own failure once", async () => {
    const { local } = cloneWithRemote();
    git(local, 'remote', 'set-url', 'origin', join(local, 'missing.git'));
    const error = await fetchBranch(toRepoPath(local), 'origin', toBranchName('main')).catch(
      (caught: unknown) => caught
    );
    if (!(error instanceof RemoteUnreadableError)) throw error;
    expect(error).toMatchObject({ kind: 'unclassified', code: 128 });
    expect(error.message.split('does not appear to be a git repository')).toHaveLength(2);
    expect(error.message.split('(exit code 128)')).toHaveLength(2);
  });
});
