/** The copy record against real git: which untracked copies removal does not count as work. */
import { describe, expect, test } from 'bun:test';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { hasUncommittedChangesStrict, readUncommittedWork } from './branch';
import { recordUntrackedCopies } from './copy-record';
import { toWorktreePath } from './types';

const trackTempRoot = trackTempRoots();

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(
    ['git', '-c', 'user.name=T', '-c', 'user.email=t@e.com', '-c', 'commit.gpgsign=false', ...args],
    { cwd, stdout: 'pipe', stderr: 'pipe' }
  );
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString()}`);
  }
  return result.stdout.toString().trim();
}

/**
 * A main checkout holding an untracked `settings.json`, a `conf/` directory and an
 * ignored `.env`, and a linked worktree they were copied into, as `copyFiles` does.
 */
function copiedWorktree(): { repo: string; worktree: string; record: string } {
  const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'copy-record-')));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, '.gitignore'), '.env\n');
  writeFileSync(join(repo, 'README.md'), '# fixture\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'initial');
  writeFileSync(join(repo, 'settings.json'), '{"a":1}\n');
  mkdirSync(join(repo, 'conf'));
  writeFileSync(join(repo, 'conf', 'one.yaml'), 'one: 1\n');
  writeFileSync(join(repo, '.env'), 'SECRET=1\n');
  const worktree = join(root, 'worktree');
  git(repo, 'worktree', 'add', '-q', worktree, '-b', 'feature');
  for (const path of ['settings.json', 'conf', '.env']) {
    cpSync(join(repo, path), join(worktree, path), { recursive: true });
  }
  const gitDir = git(worktree, 'rev-parse', '--path-format=absolute', '--git-dir');
  return { repo, worktree, record: join(gitDir, 'archon-copied-files.json') };
}

async function recorded(): Promise<{ repo: string; worktree: string; record: string }> {
  const fixture = copiedWorktree();
  await recordUntrackedCopies(toWorktreePath(fixture.worktree), ['settings.json', 'conf', '.env']);
  return fixture;
}

describe('the copy record', () => {
  test('untouched copies are not work, whatever the main checkout does later', async () => {
    const { repo, worktree } = await recorded();
    writeFileSync(join(repo, 'settings.json'), '{"a":2}\n');
    rmSync(join(repo, 'conf'), { recursive: true });

    expect(await readUncommittedWork(toWorktreePath(worktree))).toBe('untouched-copies');
    expect(await hasUncommittedChangesStrict(toWorktreePath(worktree))).toBe(false);
  });

  test.each<[string, (worktree: string) => void]>([
    ['an edited copy', wt => writeFileSync(join(wt, 'settings.json'), '{"a":3}\n')],
    [
      'an edited file in a copied directory',
      wt => writeFileSync(join(wt, 'conf', 'one.yaml'), 'x'),
    ],
    ['a new file in a copied directory', wt => writeFileSync(join(wt, 'conf', 'two.yaml'), 'two')],
    [
      'a copy replaced by a symlink',
      wt => {
        rmSync(join(wt, 'settings.json'));
        symlinkSync(join(wt, 'README.md'), join(wt, 'settings.json'));
      },
    ],
    ['a tracked change beside the copies', wt => writeFileSync(join(wt, 'README.md'), 'edited')],
  ])('%s is work', async (_name, change) => {
    const { worktree } = await recorded();
    change(worktree);

    expect(await readUncommittedWork(toWorktreePath(worktree))).toBe('work');
  });

  test('an ignored copy is not recorded', async () => {
    const { worktree, record } = copiedWorktree();
    rmSync(join(worktree, 'settings.json'));
    rmSync(join(worktree, 'conf'), { recursive: true });

    await recordUntrackedCopies(toWorktreePath(worktree), ['.env']);

    expect(existsSync(record)).toBe(false);
    expect(await readUncommittedWork(toWorktreePath(worktree))).toBe('none');
  });

  test('without a record, an untracked copy is work', async () => {
    const { worktree } = copiedWorktree();

    expect(await readUncommittedWork(toWorktreePath(worktree))).toBe('work');
  });

  test('a record with keys it does not know is still read', async () => {
    const { worktree, record } = await recorded();
    const parsed = (await Bun.file(record).json()) as { files: object[] };
    writeFileSync(
      record,
      JSON.stringify({ version: 2, files: parsed.files.map(f => ({ ...f, mode: 1 })) })
    );

    expect(await readUncommittedWork(toWorktreePath(worktree))).toBe('untouched-copies');
  });

  test('a malformed record is an error, not a guess', async () => {
    const { worktree, record } = await recorded();
    writeFileSync(record, '{"files":[{"path":"settings.json"}]}');

    await expect(readUncommittedWork(toWorktreePath(worktree))).rejects.toThrow(
      `Malformed worktree copy record at ${record}`
    );
  });
});
