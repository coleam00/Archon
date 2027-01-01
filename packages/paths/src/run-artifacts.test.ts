import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  listRunArtifactFiles,
  listRunArtifacts,
  readRunArtifact,
  resolveRunArtifact,
} from './run-artifacts';
import { removeTempTree } from './test-utils';

const isWin = process.platform === 'win32';
/** Windows ignores a directory's mode, and root reads a locked one. */
const cannotLock = isWin || process.getuid?.() === 0;

let home: string;
let dir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'archon-run-artifacts-'));
  dir = join(home, 'run');
  mkdirSync(join(dir, 'review'), { recursive: true });
  writeFileSync(join(dir, 'plan.md'), '# plan');
  writeFileSync(join(dir, 'review', 'a.md'), 'x');
  writeFileSync(join(home, 'secret.txt'), 'secret');
});

afterEach(() => removeTempTree(home));

describe('listRunArtifacts', () => {
  test('lists a directory before its subdirectories, and counts or skips the engine child', async () => {
    writeFileSync(join(dir, 'z.md'), 'x');
    mkdirSync(join(dir, '.archon', 'typed-artifacts'), { recursive: true });
    writeFileSync(join(dir, '.archon', 'typed-artifacts', 'one.json'), '{}');
    const paths = ['plan.md', 'z.md', 'review/a.md'];
    expect(await listRunArtifacts(dir, { engineFiles: 'count' })).toEqual({
      paths,
      engineFiles: 1,
      unreadable: [],
    });
    expect(await listRunArtifacts(dir, { engineFiles: 'skip' })).toEqual({
      paths,
      engineFiles: 0,
      unreadable: [],
    });
  });

  test.skipIf(cannotLock)('names a locked directory, and skips one of the engine', async () => {
    const locked = [join(dir, 'review'), join(dir, '.archon')];
    mkdirSync(join(dir, '.archon'));
    for (const path of locked) chmodSync(path, 0o000);
    try {
      const named = async (engineFiles: 'count' | 'skip'): Promise<string[]> =>
        (await listRunArtifacts(dir, { engineFiles })).unreadable.map(({ path }) => path);
      expect(await named('count')).toEqual(['.archon', 'review']);
      expect(await named('skip')).toEqual(['review']);
    } finally {
      for (const path of locked) chmodSync(path, 0o755);
    }
  });

  test('a directory that does not exist holds nothing', async () => {
    expect(await listRunArtifacts(join(home, 'gone'), { engineFiles: 'count' })).toEqual({
      paths: [],
      engineFiles: 0,
      unreadable: [],
    });
  });
});

test.skipIf(isWin)(
  'listRunArtifactFiles leaves out a link that names no file of the run',
  async () => {
    symlinkSync('plan.md', join(dir, 'link.md'));
    symlinkSync(join(home, 'secret.txt'), join(dir, 'outward.txt'));
    symlinkSync('review', join(dir, 'to-directory'));
    symlinkSync('gone.md', join(dir, 'broken.md'));
    const { files, unreadable } = await listRunArtifactFiles(dir);
    expect(files.map(({ path, size }) => [path, size])).toEqual([
      ['link.md', 6],
      ['plan.md', 6],
      ['review/a.md', 1],
    ]);
    expect(unreadable).toEqual([]);
  }
);

describe('resolveRunArtifact', () => {
  test('says what each path is', async () => {
    expect(await resolveRunArtifact(dir, 'plan.md')).toMatchObject({ kind: 'file', size: 6 });
    expect(await resolveRunArtifact(dir, 'review')).toEqual({ kind: 'directory' });
    expect(await resolveRunArtifact(dir, '../secret.txt')).toEqual({ kind: 'outside' });
    expect(await resolveRunArtifact(dir, 'plan.md/x')).toEqual({ kind: 'missing' });
    expect(await resolveRunArtifact(join(home, 'gone'), 'plan.md')).toEqual({ kind: 'missing' });
  });

  test.skipIf(isWin)(
    'follows a link inside and never says where an outward one leads',
    async () => {
      symlinkSync('plan.md', join(dir, 'link.md'));
      symlinkSync(join(home, 'secret.txt'), join(dir, 'outward.txt'));
      symlinkSync('gone.md', join(dir, 'broken.md'));
      expect(await resolveRunArtifact(dir, 'link.md')).toMatchObject({ kind: 'file', size: 6 });
      expect(await resolveRunArtifact(dir, 'outward.txt')).toEqual({ kind: 'outside' });
      expect(await resolveRunArtifact(dir, 'broken.md')).toEqual({ kind: 'missing' });
    }
  );

  test.skipIf(isWin)('does not wait on a pipe', async () => {
    Bun.spawnSync(['mkfifo', join(dir, 'pipe')]);
    expect(await readRunArtifact(dir, 'pipe')).toMatchObject({ kind: 'unreadable' });
  });
});

test('readRunArtifact returns the bytes unchanged', async () => {
  const bytes = Buffer.from('89504e47fffe00', 'hex');
  writeFileSync(join(dir, 'report.png'), bytes);
  expect(await readRunArtifact(dir, 'report.png')).toEqual({
    kind: 'file',
    bytes,
    size: 7,
    modifiedAt: expect.any(Date),
  });
  // One part of it, with the size of the whole.
  expect(await readRunArtifact(dir, 'report.png', { offset: 2, length: 3 })).toEqual({
    kind: 'file',
    bytes: bytes.subarray(2, 5),
    size: 7,
    modifiedAt: expect.any(Date),
  });
  expect(await readRunArtifact(dir, 'report.png', { offset: 9 })).toEqual({
    kind: 'file',
    bytes: Buffer.alloc(0),
    size: 7,
    modifiedAt: expect.any(Date),
  });
  expect(await readRunArtifact(dir, '../secret.txt')).toEqual({ kind: 'outside' });
});
