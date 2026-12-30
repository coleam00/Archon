import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { GitFailure } from './errors';
import { execFileAsync } from './exec';
import { gitDeadline } from './git-deadline';
import { GIT_TIMEOUT_MS } from './git-timeouts';
import { fetchWithRetry } from './fetch';
import { toRepoPath } from './types';

const trackTempRoot = trackTempRoots();

describe('gitDeadline', () => {
  test('a call that names no bound gets the default', () => {
    expect(gitDeadline().bound).toBe(GIT_TIMEOUT_MS);
    expect(gitDeadline(300).bound).toBe(300);
  });

  test.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'a bound of %p is refused, never run unbounded',
    bound => {
      expect(() => gitDeadline(bound)).toThrow(RangeError);
    }
  );

  test('every git call goes through it, so a zero bound fails before git starts', async () => {
    await expect(execFileAsync('git', ['--version'], { timeout: 0 })).rejects.toThrow(RangeError);
  });
});

// The stub is a shell script, which execFile runs only where it can exec a `#!` file.
describe.skipIf(process.platform === 'win32')('a stalled git call', () => {
  const realGit = Bun.which('git');
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))
  );

  /** A committed repository whose `origin` is another local repository. */
  function repository(): string {
    const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-git-deadline-')));
    const repo = join(root, 'repo');
    const git = (...args: string[]): void => {
      const result = spawnSync('git', args, { env, encoding: 'utf8' });
      if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
    };
    git('init', '-q', join(root, 'origin'));
    git('init', '-q', repo);
    git(
      '-C',
      repo,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'x'
    );
    git('-C', repo, 'remote', 'add', 'origin', join(root, 'origin'));
    return repo;
  }

  /**
   * The env whose `git` sleeps for the subcommand `stalls` and records each time it does; every
   * other subcommand runs the real git. `exec` makes the sleep the process the timeout kills: a
   * forked sleep would keep the stdout pipe open, and execFile would wait on it after the kill.
   */
  function stalling(stalls: string): { env: NodeJS.ProcessEnv; stalled: () => number } {
    if (!realGit) throw new Error('git is not on PATH');
    const bin = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-stalling-git-')));
    const log = join(bin, 'stalled');
    writeFileSync(log, '');
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\ncase " $* " in *" ${stalls} "*) echo >> '${log}'; exec sleep 30;; esac\nexec '${realGit}' "$@"\n`
    );
    chmodSync(join(bin, 'git'), 0o755);
    return {
      env: { ...env, PATH: `${bin}${delimiter}${env.PATH ?? ''}` },
      stalled: () => readFileSync(log, 'utf8').length,
    };
  }

  async function timedOut(call: Promise<unknown>): Promise<GitFailure> {
    const started = performance.now();
    const failure = await call.then(
      () => undefined,
      (error: unknown) => error
    );
    expect(performance.now() - started).toBeLessThan(3_000);
    expect(failure).toBeInstanceOf(GitFailure);
    expect((failure as GitFailure).kind).toBe('timeout');
    expect((failure as GitFailure).message).toContain('timed out after 300 ms');
    return failure as GitFailure;
  }

  test('a read ends at its bound, naming the command and the checkout', async () => {
    const repo = repository();
    const stub = stalling('status');
    const failure = await timedOut(
      execFileAsync('git', ['-C', repo, 'status'], { env: stub.env, timeout: 300 })
    );
    expect(failure.message).toContain(`git -C ${repo} status`);
  });

  test('a fetch ends at its bound and is not retried', async () => {
    const repo = repository();
    const stub = stalling('fetch');
    const failure = await timedOut(
      fetchWithRetry(toRepoPath(repo), ['origin'], { env: stub.env, timeout: 300 })
    );
    expect(failure.message).toContain(`git -C ${repo} fetch origin`);
    expect(stub.stalled()).toBe(1);
  });

  test('a worktree add ends at its bound', async () => {
    const repo = repository();
    const stub = stalling('worktree');
    const target = join(repo, '..', 'wt');
    const failure = await timedOut(
      execFileAsync('git', ['-C', repo, 'worktree', 'add', target], {
        env: stub.env,
        timeout: 300,
      })
    );
    expect(failure.message).toContain(`git -C ${repo} worktree add ${target}`);
  });

  test('a call that runs in its cwd names that checkout', async () => {
    const repo = repository();
    const stub = stalling('status');
    const failure = await timedOut(
      execFileAsync('git', ['status'], { cwd: repo, env: stub.env, timeout: 300 })
    );
    expect(failure.message).toContain(`timed out after 300 ms in ${repo}`);
  });
});
