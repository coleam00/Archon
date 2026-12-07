/** The copy record against real git: which untracked copies merged cleanup may set aside. */
import { describe, expect, test } from 'bun:test';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { hasUncommittedChangesStrict } from './branch';
import {
  readUncommittedWork,
  recordUntrackedCopies,
  withUntouchedCopiesAside,
} from './copy-record';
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
  test('untouched copies are set aside, whatever the main checkout does later', async () => {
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

describe('removal with the copies set aside', () => {
  const remove = (fixture: Fixture) => async () => {
    git(fixture.repo, 'worktree', 'remove', fixture.worktree);
  };

  test('Git removes a checkout whose only changes are untouched copies', async () => {
    const fixture = await record(copiedWorktree());

    await withUntouchedCopiesAside(toWorktreePath(fixture.worktree), remove(fixture));

    expect(existsSync(fixture.worktree)).toBe(false);
  });

  test('a removal Git refuses leaves every copy where it was', async () => {
    const fixture = await record(copiedWorktree());
    git(fixture.repo, 'worktree', 'lock', fixture.worktree);

    await expect(
      withUntouchedCopiesAside(toWorktreePath(fixture.worktree), remove(fixture))
    ).rejects.toThrow('locked');

    expect(readFileSync(join(fixture.worktree, 'settings.json'), 'utf8')).toBe('{"a":1}\n');
    expect(readFileSync(join(fixture.worktree, 'conf', 'one.yaml'), 'utf8')).toBe('one: 1\n');
    expect(await read(fixture)).toBe('untouched-copies');
  });

  test('with other work there, nothing is moved and Git refuses as before', async () => {
    const fixture = await record(copiedWorktree());
    writeFileSync(join(fixture.worktree, 'conf', 'two.yaml'), 'two');

    await expect(
      withUntouchedCopiesAside(toWorktreePath(fixture.worktree), async () => {
        expect(existsSync(join(fixture.worktree, 'settings.json'))).toBe(true);
        await remove(fixture)();
      })
    ).rejects.toThrow('untracked');
    expect(await read(fixture)).toBe('work');
  });
});
