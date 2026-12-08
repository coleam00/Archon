/**
 * The remote branch reads against a real bare remote. Each read must ask the remote for
 * the one ref it needs, never the whole branch list, and only an exact ref counts: an
 * `ls-remote` pattern also matches the tail of a longer ref.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import * as exec from './exec';
import { inspectRemoteBranch, inspectRemoteDefaultBranch } from './remote-branches';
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
function cloneWithRemote(): { local: string; remote: string } {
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
  return { local, remote };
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

  test('an unreadable remote is unavailable, not a missing branch', async () => {
    const { local } = cloneWithRemote();
    git(local, 'remote', 'set-url', 'origin', join(local, 'missing.git'));
    const read = await inspectRemoteBranch(target(local), 'foo');
    expect(read.status).toBe('unavailable');
    if (read.status === 'unavailable')
      expect(read.evidence).toStartWith('git ls-remote origin exited with code 128: ');
  });
});
