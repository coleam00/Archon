import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { Codebase } from '../schemas/codebase';
import { listProjects, type ListedProject } from './project-list';
import { clearRemoteAliasSource, setRemoteAliasSource } from './remote-aliases';

const trackRoot = trackTempRoots();
afterEach(() => {
  clearRemoteAliasSource();
  setSystemTime();
});

const scratch = async (): Promise<string> =>
  trackRoot(await mkdtemp(join(tmpdir(), 'archon-project-list-')));

/** A stored project, by default at a directory that exists. */
const stored = (id: string, day: number, fields: Partial<Codebase> = {}): Codebase => ({
  id,
  name: `acme/${id}`,
  kind: 'repo',
  repository_url: null,
  default_cwd: tmpdir(),
  storage_key: null,
  default_branch: null,
  ai_assistant_type: null,
  commands: {},
  created_at: new Date(Date.UTC(2024, 0, day)),
  updated_at: new Date(Date.UTC(2024, 0, day)),
  ...fields,
});

const list = (...claims: Codebase[]): Promise<ListedProject[]> =>
  listProjects({ listCodebaseClaims: async () => claims });

/** Every row's ID, in order, with the ID of the project it is marked a duplicate of. */
const marks = (rows: ListedProject[]): [string, string | undefined][] =>
  rows.map(row => [row.codebase.id, row.duplicateOf?.id]);

test('the oldest project stands for a remote, whatever the order and spelling, and no row is left out', async () => {
  const rows = await list(
    stored('newest', 3, { repository_url: 'https://GitHub.com/ACME/Web' }),
    stored('oldest', 1, { repository_url: 'https://github.com/acme/web' }),
    stored('middle', 2, { repository_url: 'git@github.com:acme/web.git' }),
    stored('other', 4, { repository_url: 'https://example.com/acme/web' })
  );
  expect(marks(rows)).toEqual([
    ['newest', 'oldest'],
    ['oldest', undefined],
    ['middle', 'oldest'],
    ['other', undefined],
  ]);
  expect(rows[0]?.duplicateOf).toEqual({ id: 'oldest', name: 'acme/oldest' });
});

test('two spellings of one local path are one remote', async () => {
  const root = await scratch();
  const rows = await list(
    stored('newer', 2, { repository_url: join(root, 'missing.git') }),
    stored('older', 1, { repository_url: `${root}/segment/../missing.git` })
  );
  expect(marks(rows)).toEqual([
    ['newer', 'older'],
    ['older', undefined],
  ]);
});

test('a folder project is never a duplicate, nor stands for a remote', async () => {
  const repository_url = 'https://github.com/acme/folders';
  const rows = await list(
    stored('folder', 1, { kind: 'folder', repository_url }),
    stored('repo', 2, { repository_url }),
    stored('second', 3, { repository_url })
  );
  expect(marks(rows)).toEqual([
    ['folder', undefined],
    ['repo', undefined],
    ['second', 'repo'],
  ]);
});

test('when the aliases cannot be read, every project is listed and none is a duplicate', async () => {
  const repository_url = 'https://github.com/acme/unread';
  setRemoteAliasSource(async () => {
    throw new Error('a forge plugin did not answer');
  });
  expect(
    marks(await list(stored('a', 1, { repository_url }), stored('b', 2, { repository_url })))
  ).toEqual([
    ['a', undefined],
    ['b', undefined],
  ]);
});

test('a repository stored without a URL is compared by its checkout, which is read again after a minute', async () => {
  const checkout = await scratch();
  const git = (...args: string[]) => execFileSync('git', ['-C', checkout, ...args]);
  const remote = (name: string): string => `https://github.com/acme/${name}`;
  git('init', '-q');
  git('remote', 'add', 'origin', remote('kept'));
  const older = stored('no-url', 1, { default_cwd: checkout });
  const newer = stored('with-url', 2, { repository_url: remote('kept') });
  const owner = async (project: Codebase): Promise<string | undefined> =>
    (await list(older, project))[1]?.duplicateOf?.id;

  const start = Date.now();
  setSystemTime(start);
  expect(await owner(newer)).toBe('no-url');

  git('remote', 'set-url', 'origin', remote('changed'));
  // A list in between does not extend the minute.
  setSystemTime(start + 40_000);
  expect(await owner(newer)).toBe('no-url');
  // A stored field that changed is seen at once, against the identity still kept.
  expect(await owner({ ...newer, repository_url: remote('changed') })).toBeUndefined();
  setSystemTime(start + 60_000);
  expect(await owner(newer)).toBeUndefined();
  expect(await owner({ ...newer, repository_url: remote('changed') })).toBe('no-url');
});

test('a checkout that is missing or cannot be read is a problem of its own row', async () => {
  const root = await scratch();
  const file = join(root, 'file');
  await writeFile(file, '');
  await mkdir(join(root, 'good'));
  const rows = await list(
    stored('good', 1, { kind: 'folder', default_cwd: join(root, 'good') }),
    stored('gone', 2, { kind: 'folder', default_cwd: join(root, 'gone') }),
    stored('unreadable', 3, { kind: 'folder', default_cwd: join(file, 'checkout') })
  );
  expect(rows[0]).not.toHaveProperty('problem');
  expect(rows[1]?.problem?.kind).toBe('missing_checkout');
  // Windows answers ENOENT for a path below a file.
  if (process.platform !== 'win32') {
    expect(rows[2]?.problem?.kind).toBe('unreadable_checkout');
    expect(rows[2]?.problem?.message).toContain('ENOTDIR');
  }
  expect(rows[2]?.problem?.message).toContain('archon project move --project acme/unreadable');
});

test('what the list adds to a stored row holds no credential of its remote', async () => {
  const repository_url = 'https://user:synthetic-secret@github.com/acme/private';
  const rows = await list(
    stored('first', 1, { repository_url, default_cwd: '/nowhere/first' }),
    stored('second', 2, { repository_url, default_cwd: '/nowhere/second' })
  );
  expect(marks(rows)[1]).toEqual(['second', 'first']);
  expect(
    JSON.stringify(rows.map(({ duplicateOf, problem }) => ({ duplicateOf, problem })))
  ).not.toContain('synthetic-secret');
});
