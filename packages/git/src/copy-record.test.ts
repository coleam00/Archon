/** The copy record against real git: which untracked copies merged cleanup may let go. */
import { describe, expect, test } from 'bun:test';
import {
  copyFileSync,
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
import { hasUncommittedChangesStrict, readIndexHiding } from './branch';
import { readUncommittedWork, recordUntrackedCopies } from './copy-record';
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

interface Fixture {
  repo: string;
  worktree: string;
  record: string;
}

/**
 * A main checkout holding an untracked `settings.json`, a `conf/` directory and an
 * ignored `.env`, and a linked worktree they were copied into, as `copyFiles` does.
 */
function copiedWorktree(): Fixture {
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

async function record(fixture: Fixture): Promise<Fixture> {
  await recordUntrackedCopies(toWorktreePath(fixture.worktree), fixture.repo, [
    'settings.json',
    'conf',
    '.env',
  ]);
  return fixture;
}

const read = (fixture: Fixture) => readUncommittedWork(toWorktreePath(fixture.worktree));

describe('the copy record', () => {
  test('untouched copies are not work, whatever the main checkout does later', async () => {
    const fixture = await record(copiedWorktree());
    writeFileSync(join(fixture.repo, 'settings.json'), '{"a":2}\n');
    rmSync(join(fixture.repo, 'conf'), { recursive: true });

    expect(await read(fixture)).toBe('untouched-copies');
    // Every other remover keeps the strict rule.
    expect(await hasUncommittedChangesStrict(toWorktreePath(fixture.worktree))).toBe(true);
  });

  test.each<[string, (fixture: Fixture) => void]>([
    ['an edited copy', f => writeFileSync(join(f.worktree, 'settings.json'), '{"a":3}\n')],
    [
      'an edited file in a copied directory',
      f => writeFileSync(join(f.worktree, 'conf', 'one.yaml'), 'x'),
    ],
    [
      'a new file in a copied directory',
      f => writeFileSync(join(f.worktree, 'conf', 'two.yaml'), 'two'),
    ],
    [
      // Same bytes as the recorded copy, so only the file type tells them apart.
      'a copy replaced by a symlink to an identical file',
      f => {
        rmSync(join(f.worktree, 'settings.json'));
        symlinkSync(join(f.repo, 'settings.json'), join(f.worktree, 'settings.json'));
      },
    ],
    ['a tracked change beside the copies', f => writeFileSync(join(f.worktree, 'README.md'), 'x')],
  ])('%s is work', async (_name, change) => {
    const fixture = await record(copiedWorktree());
    change(fixture);

    expect(await read(fixture)).toBe('work');
  });

  test('a destination written as an absolute or ./ path is recorded as the copy made it', async () => {
    const fixture = copiedWorktree();
    // `copyWorktreeFile` joins each entry onto the worktree root, so these name the same files.
    await recordUntrackedCopies(toWorktreePath(fixture.worktree), fixture.repo, [
      '/settings.json',
      './conf',
    ]);

    expect(await read(fixture)).toBe('untouched-copies');
  });

  test('a file the copy did not write, under a copied directory, is not recorded', async () => {
    const fixture = copiedWorktree();
    // What a post-checkout hook writes before setup copies the directory over it.
    writeFileSync(join(fixture.worktree, 'conf', 'checkout-note'), 'hook output');

    await record(fixture);

    expect(await read(fixture)).toBe('work');
  });

  test('an ignored copy is not recorded', async () => {
    const fixture = copiedWorktree();
    rmSync(join(fixture.worktree, 'settings.json'));
    rmSync(join(fixture.worktree, 'conf'), { recursive: true });

    await recordUntrackedCopies(toWorktreePath(fixture.worktree), fixture.repo, ['.env']);

    expect(existsSync(fixture.record)).toBe(false);
    expect(await read(fixture)).toBe('none');
  });

  test('without a record, an untracked copy is work', async () => {
    expect(await read(copiedWorktree())).toBe('work');
  });

  test('a record with keys it does not know is still read', async () => {
    const fixture = await record(copiedWorktree());
    const parsed = (await Bun.file(fixture.record).json()) as { files: object[] };
    writeFileSync(
      fixture.record,
      JSON.stringify({ version: 2, files: parsed.files.map(f => ({ ...f, mode: 1 })) })
    );

    expect(await read(fixture)).toBe('untouched-copies');
  });

  test('a malformed record is an error, not a guess', async () => {
    const fixture = await record(copiedWorktree());
    writeFileSync(fixture.record, '{"files":[{"path":"settings.json"}]}');

    await expect(read(fixture)).rejects.toThrow(
      `Malformed worktree copy record at ${fixture.record}`
    );
  });

  test('a flag in the index that can hide changes keeps the copies counted as work', async () => {
    const fixture = await record(copiedWorktree());
    // Removing the copies takes one --force, which would also pass what the index hides.
    git(fixture.worktree, 'update-index', '--skip-worktree', 'README.md');

    expect(await read(fixture)).toBe('work');
  });

  test('a copy of a symlinked source is recorded: the copy reads through the link', async () => {
    const fixture = copiedWorktree();
    writeFileSync(join(fixture.repo, 'settings.real.json'), '{"real":1}\n');
    rmSync(join(fixture.repo, 'settings.json'));
    symlinkSync(join(fixture.repo, 'settings.real.json'), join(fixture.repo, 'settings.json'));
    // What `copyWorktreeFile` does for a single file: copyFile follows the link.
    copyFileSync(join(fixture.repo, 'settings.json'), join(fixture.worktree, 'settings.json'));

    await record(fixture);

    expect(await read(fixture)).toBe('untouched-copies');
  });
});

describe('readIndexHiding', () => {
  test('an assume-unchanged file counts while present and not once it is gone', async () => {
    const { worktree } = copiedWorktree();
    git(worktree, 'update-index', '--assume-unchanged', 'README.md');
    expect(git(worktree, 'ls-files', '-v', 'README.md')).toStartWith('h ');

    expect(await readIndexHiding(toWorktreePath(worktree))).toEqual({
      submodule: false,
      flaggedFile: true,
    });
    rmSync(join(worktree, 'README.md'));
    expect((await readIndexHiding(toWorktreePath(worktree))).flaggedFile).toBe(false);
  });
});
