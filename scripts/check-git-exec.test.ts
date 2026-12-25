import { describe, expect, test } from 'bun:test';
import {
  checkFetches,
  checkRepository,
  checkSource,
  checkWorktreeCommands,
  isTestSource,
} from './check-git-exec';

const check = (text: string): string[] => checkSource('packages/x/src/a.ts', text);

describe('git exec boundary', () => {
  test.each([
    ["import { spawn } from 'child_process';\nspawn('git', ['status']);"],
    ["import { execFile } from 'node:child_process';\nexecFile('git', ['status'], () => {});"],
    ["import { execSync } from 'node:child_process';\nexecSync('git status');"],
    ["import * as cp from 'node:child_process';\ncp.spawnSync('git', ['status']);"],
    ["import cp from 'child_process';\ncp.execFileSync('git', ['status']);"],
    ["import { spawn as start } from 'child_process';\nstart('git', []);"],
    [
      "import { execFile } from 'child_process';\nimport { promisify } from 'util';\nconst run = promisify(execFile);\nawait run('git', ['status']);",
    ],
    ["Bun.spawn(['git', 'status']);"],
    ["Bun.spawnSync(['git', 'status']);"],
  ])('refuses a direct git start: %s', text => {
    const failures = check(text);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toStartWith('packages/x/src/a.ts:');
    expect(failures[0]).toContain('execFileAsync from @archon/git');
  });

  test.each([
    ["import { execFileAsync } from '@archon/git';\nawait execFileAsync('git', ['status']);"],
    ["import { spawn } from 'child_process';\nspawn('docker', ['exec', 'c', 'git', 'status']);"],
    ["Bun.spawn(['bun', 'git']);"],
    ['spawn("git", []);'],
  ])('allows what does not start git through child_process: %s', text => {
    expect(check(text)).toEqual([]);
  });

  test.each([
    ["await execFileAsync('git', ['-C', repo, 'worktree', 'list', '--porcelain']);"],
    ["const args = ['-C', repo, 'worktree', 'remove'];\nargs.push(path);"],
    ["await git(['worktree', 'lock', path], 10000);"],
    ["await execFileAsync('git', ['worktree', 'unlock', path]);"],
    ["await execFileAsync('git', ['worktree', 'add', ...args]);"],
    ["await execFileAsync('git', ['-C', repo, 'branch', '-D', name]);"],
    ["await execFileAsync('git', ['-C', repo, 'branch', '--merged', base]);"],
  ])('refuses a command that reads worktree entries: %s', text => {
    const failures = checkWorktreeCommands('packages/x/src/a.ts', text);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toStartWith('packages/x/src/a.ts:1 ');
    expect(failures[0]).toContain('runWorktreeCommand from @archon/git/worktree-command');
  });

  test.each([
    ["await execFileAsync('git', ['-C', repo, 'worktree', 'prune']);"],
    ["await execFileAsync('git', ['-C', repo, 'branch', '--no-track', name, commit]);"],
    ["const kinds = ['worktree', 'container'];"],
    ["runWorktreeCommand(repo, { run: 'remove', path, force: 'none' });"],
  ])('allows what does not read worktree entries: %s', text => {
    expect(checkWorktreeCommands('packages/x/src/a.ts', text)).toEqual([]);
  });

  test.each([
    ["await execFileAsync('git', ['-C', repo, 'fetch', remote]);"],
    ["const args = ['fetch', '--quiet'];"],
    ["await this.gitOut('step', 'fetch', '--quiet', remote);"],
  ])('refuses a fetch outside its owner: %s', text => {
    const failures = checkFetches('packages/x/src/a.ts', text);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toStartWith('packages/x/src/a.ts:1 ');
    expect(failures[0]).toContain('fetchWithRetry from @archon/git');
  });

  test.each([
    ['await fetchWithRetry(repo, [remote]);'],
    ["type Fetch = Client['fetch'];"],
    ['await fetch(url);'],
  ])('allows what does not spell a git fetch: %s', text => {
    expect(checkFetches('packages/x/src/a.ts', text)).toEqual([]);
  });

  test('test code is not engine code', () => {
    for (const file of [
      'packages/x/src/a.test.ts',
      'packages/x/src/a.spec.ts',
      'packages/x/src/a.conformance.ts',
      'packages/x/src/test-utils.ts',
      'packages/x/src/test/harness.ts',
      'packages/x/src/test-support/fixture.ts',
      'packages/x/src/workflows/test-fixtures/author.ts',
    ])
      expect(isTestSource(file)).toBe(true);
    expect(isTestSource('packages/x/src/latest.ts')).toBe(false);
  });

  test('the repository starts git and runs worktree commands and fetches only where they are owned', () => {
    expect(checkRepository()).toEqual([]);
  });
});
