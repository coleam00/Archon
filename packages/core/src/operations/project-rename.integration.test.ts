// @archon-test-isolated
/**
 * A rename changes a project's name and nothing else: one real SQLite store, real checkouts
 * and the real path helpers, because what must hold is that every reader agrees on one storage.
 */
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { getWorktreeBase, toRepoPath } from '@archon/git';
import {
  getManagedSourcePath,
  getProjectStoragePaths,
  projectKeyForCodebase,
  resolveProjectStorageKey,
} from '@archon/paths';
import { removeTempTree } from '@archon/paths/test-utils';
import { splitAttentionRead } from '@archon/workflows/schemas/attention-degraded';
import { itemProject } from '@archon/workflows/attention-queue';
import { readItem } from '@archon/workflows/item-read';
import { describeHold, holdScopeFlags } from '@archon/workflows/schemas/hold';
import { resolveProjectPaths } from '@archon/workflows/run-paths';
import { selectCredential } from '../credentials/selection';
import * as codebases from '../db/codebases';
import { closeDatabase, getDatabase, resetDatabase } from '../db/connection';
import { continuedItem, findItem } from '../db/items';
import { saveCredential, setDefault } from '../db/named-credentials';
import { cloneRepository, registerFolder, registerRepository } from '../handlers/clone';
import { createRegisteredWorktree } from '../workflows/registered-worktree';
import { createSqlWorkflowHost } from '../workflows/sql-host';
import { createWorkflowStore } from '../workflows/store-adapter';
import type { Codebase } from '../schemas/codebase';
import { attentionQueueSource, projectRefOf } from './attention-queue';

const OLD = 'Widinglabs/sasha-demo';
const NEW = 'sasharec/sasha';
const inherited = {
  ARCHON_HOME: process.env.ARCHON_HOME,
  DATABASE_URL: process.env.DATABASE_URL,
  TOKEN_ENCRYPTION_KEY: process.env.TOKEN_ENCRYPTION_KEY,
};
let root = '';

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'archon-project-rename-')));
  process.env.ARCHON_HOME = join(root, 'home');
  await mkdir(process.env.ARCHON_HOME);
  delete process.env.DATABASE_URL;
  resetDatabase();
});

afterEach(async () => {
  await closeDatabase();
  for (const [key, value] of Object.entries(inherited)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await removeTempTree(root);
});

function git(path: string, ...args: string[]): void {
  execFileSync('git', ['-C', path, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
}

async function checkout(name: string): Promise<string> {
  const path = join(root, 'code', name);
  await mkdir(path, { recursive: true });
  git(path, 'init', '-qb', 'main');
  git(path, 'commit', '-q', '--allow-empty', '-m', 'init');
  return path;
}

async function project(id: string): Promise<Codebase> {
  const row = await codebases.getCodebase(id);
  if (!row) throw new Error(`No project ${id}`);
  return row;
}

async function registered(name: string, directory: string): Promise<Codebase> {
  const added = await registerRepository(codebases, await checkout(directory), { name });
  return project(added.codebaseId);
}

const storageOf = (row: Codebase): string =>
  getProjectStoragePaths(resolveProjectStorageKey(row, row.default_cwd)).root;
const locations = (row: Codebase) => ({
  key: projectKeyForCodebase(row, row.default_cwd),
  storage: storageOf(row),
  worktrees: getWorktreeBase(toRepoPath(row.default_cwd), row).base,
});

/** The project directories under the scratch home's workspaces, as `owner/repo`. */
async function projectFolders(): Promise<string[]> {
  const workspaces = join(root, 'home', 'workspaces');
  const owners = await readdir(workspaces);
  const folders = await Promise.all(
    owners.map(async owner =>
      (await readdir(join(workspaces, owner))).map(name => `${owner}/${name}`)
    )
  );
  return folders.flat().sort();
}

test('a renamed project keeps its items, runs, holds, state, credentials, files and worktrees', async () => {
  const before = await registered(OLD, 'demo');
  const store = createWorkflowStore();
  const run = await store.createWorkflowRun({
    workflow_name: 'review',
    codebase_id: before.id,
    item_key: 'pr-1',
    user_message: '',
  });
  const paths = await resolveProjectPaths({ store }, before.default_cwd, run.id, before.id);
  await store.updateWorkflowRun(run.id, { output_root: storageOf(before) });
  await mkdir(paths.stateDir, { recursive: true });
  await writeFile(join(paths.stateDir, 'kept.txt'), 'kept');
  const target = { scope: 'project', projectKey: OLD } as const;
  await store.setHold({ target, setBy: 'op', reason: null });
  await store.putStateDocument({
    scope: { kind: 'project', key: OLD },
    name: 'notes',
    value: { a: 1 },
    ifRevision: 0,
    writer: { kind: 'surface', via: 'cli' },
  });
  process.env.TOKEN_ENCRYPTION_KEY = 'ab'.repeat(32);
  await saveCredential({ vendor: 'anthropic', name: 'team', kind: 'api_key', apiKey: 'x' });
  await setDefault({ vendor: 'anthropic', projectKey: OLD, name: 'team', setBy: 'op' });

  const { project: after } = await codebases.renameCodebase(before.id, NEW);

  expect(after).toMatchObject({ id: before.id, name: NEW, storage_key: OLD });
  expect(locations(after)).toEqual(locations(before));
  // The new name, the ID and the old key all name the project, whose key is unchanged.
  for (const spec of [NEW, before.id, OLD])
    expect(await projectRefOf(codebases, spec)).toEqual({
      kind: 'found',
      project: { key: OLD, codebaseId: before.id, name: NEW },
    });

  const next = await store.createWorkflowRun({
    workflow_name: 'fix',
    codebase_id: before.id,
    item_key: 'pr-1',
    user_message: '',
  });
  const item = await findItem(OLD, 'pr-1');
  if (!item) throw new Error('The item is gone');
  const itemRuns = await store.getItemRuns(OLD, 'pr-1');
  expect(
    splitAttentionRead(itemRuns?.runs ?? [])
      .values.map(row => row.id)
      .sort()
  ).toEqual([run.id, next.id].sort());
  expect(
    await getDatabase().withTransaction(query => continuedItem(query, before.id, run.id))
  ).toBe(item.id);
  await expect(store.claimPendingWorkflowRun(next.id, before.default_cwd)).rejects.toThrow(
    `held by the hold on project ${NEW}`
  );
  expect((await store.getStateDocument({ kind: 'project', key: OLD }, 'notes'))?.value).toEqual({
    a: 1,
  });
  expect(
    await selectCredential('anthropic', projectKeyForCodebase(after, after.default_cwd))
  ).toMatchObject({ state: 'named', name: 'team', scope: 'project' });

  // New runs and worktrees go where the old ones are, and no second folder appears.
  const nextPaths = await resolveProjectPaths({ store }, after.default_cwd, next.id, after.id);
  expect(dirname(nextPaths.artifactsDir)).toBe(dirname(paths.artifactsDir));
  expect(await readFile(join(nextPaths.stateDir, 'kept.txt'), 'utf8')).toBe('kept');
  const { env } = await createRegisteredWorktree(createSqlWorkflowHost().records.isolation, {
    request: {
      codebaseId: after.id,
      project: after,
      canonicalRepoPath: toRepoPath(after.default_cwd),
      workflowType: 'task',
      identifier: 'after-rename',
    },
    createdByPlatform: 'test',
  });
  expect(env.workingPath.startsWith(join(storageOf(before), 'worktrees'))).toBe(true);
  expect(await projectFolders()).toEqual([OLD]);
});

test('a rename that fails after its write leaves the old name and records nothing', async () => {
  const row = await registered(OLD, 'demo');
  await getDatabase().query('UPDATE remote_agent_codebases SET storage_key = NULL');
  const db = getDatabase();
  const transact = db.withTransaction.bind(db);
  const crash = spyOn(db, 'withTransaction').mockImplementationOnce((body, options) =>
    transact(async query => {
      await body(query);
      throw new Error('crashed before the commit');
    }, options)
  );
  try {
    await expect(codebases.renameCodebase(row.id, NEW)).rejects.toThrow('crashed');
  } finally {
    crash.mockRestore();
  }
  expect(await project(row.id)).toMatchObject({ name: OLD, storage_key: null });
  expect((await codebases.renameCodebase(row.id, NEW)).project).toMatchObject({
    name: NEW,
    storage_key: OLD,
  });
});

test('a project registered under the freed name gets a name, key and storage of its own', async () => {
  const renamed = await registered(OLD, 'demo');
  await codebases.renameCodebase(renamed.id, NEW);
  const kept = locations(await project(renamed.id));

  const byPath = await registered(OLD, 'other');
  const managed = await codebases.createManagedCodebase({
    name: OLD,
    default_cwd: join(root, 'unused'),
    repository_url: 'https://forge.example/Widinglabs/sasha-demo',
  });
  const origin = await checkout('Widinglabs/sasha-demo');
  const cloned = await project((await cloneRepository(codebases, `file://${origin}`)).codebaseId);
  const others = [byPath, managed, cloned];
  expect(others.map(row => row.name)).toEqual([`${OLD}-2`, `${OLD}-3`, `${OLD}-4`]);
  expect(others.map(row => row.storage_key)).toEqual(others.map(row => row.name));
  expect(cloned.default_cwd).toBe(getManagedSourcePath(cloned) ?? '');
  expect(locations(await project(renamed.id))).toEqual(kept);
  // Unallocated, the name alone would put the newcomer on the renamed project's storage.
  await expect(
    codebases.createCodebase({ name: OLD, default_cwd: join(root, 'direct') })
  ).rejects.toThrow('already owned by "sasharec/sasha"');
});

test('a folder project renames too, and its freed name does not share its storage', async () => {
  const folder = async (directory: string) => {
    const path = join(root, 'ops', directory);
    await mkdir(path, { recursive: true });
    return project((await registerFolder(codebases, path, 'Client Ops')).codebaseId);
  };
  const first = await folder('a');
  const { project: renamed } = await codebases.renameCodebase(first.id, 'Other');
  expect(renamed.storage_key).toBe('_folder/client-ops');
  expect(storageOf(renamed)).toBe(storageOf(first));
  const second = await folder('b');
  expect(second.storage_key).toBe('_folder/client-ops-2');
  expect(storageOf(second)).not.toBe(storageOf(renamed));
});

test('text that names one project and keys another is ambiguous, never guessed', async () => {
  const [first, second] = [await registered(OLD, 'demo'), await registered('acme/api', 'api')];
  await codebases.renameCodebase(first.id, NEW);
  await codebases.renameCodebase(second.id, OLD);
  const lookup = await projectRefOf(codebases, OLD);
  if (lookup.kind !== 'ambiguous') throw new Error(`Resolved to ${lookup.kind}`);
  expect(lookup.candidates.map(row => row.id).sort()).toEqual([first.id, second.id].sort());
  for (const [spec, id, key] of [
    [first.id, first.id, OLD],
    [second.id, second.id, 'acme/api'],
    ['acme/api', second.id, 'acme/api'],
  ])
    expect(await projectRefOf(codebases, spec)).toMatchObject({
      kind: 'found',
      project: { codebaseId: id, key },
    });
});

test('after another project takes the freed name, text names the right project and its commands resolve', async () => {
  const [first, second] = [await registered(OLD, 'demo'), await registered('acme/api', 'api')];
  const host = createSqlWorkflowHost();
  const { store } = host.deps;
  const item = { projectKey: OLD, key: 'pr-1' };
  await store.setHold({ target: { scope: 'item', ...item }, setBy: 'op', reason: null });
  await codebases.renameCodebase(first.id, NEW);
  await codebases.renameCodebase(second.id, OLD);
  // An old row with a relative path names no storage; it must not break reading the others.
  await getDatabase().query(
    "INSERT INTO remote_agent_codebases (id, name, default_cwd, created_at) VALUES ('broken', 'broken', 'code/broken', '2020-01-01')"
  );

  const [hold] = (await store.listHolds()).holds;
  if (!hold) throw new Error('The hold is gone');
  expect(hold.target).toMatchObject({ item, project: { id: first.id, name: NEW } });
  expect(describeHold(hold)).toStartWith(`the hold on item pr-1 in project ${NEW} `);
  expect(holdScopeFlags(hold.target)).toBe(`--project ${first.id} --item pr-1`);

  const read = await readItem(attentionQueueSource(store, host.records.isolation), OLD, 'pr-1');
  expect(read).toMatchObject({ item, project: { id: first.id, name: NEW } });
  if (!read) throw new Error('The item is gone');
  expect(await itemProject(store, read.item)).toEqual({
    key: OLD,
    codebaseId: first.id,
    name: NEW,
  });
  // A key no registered project has shows as itself.
  expect(await store.getProjectByKey('acme/gone')).toBeNull();
  expect(await store.getProjectByKey('acme/api')).toEqual({ id: second.id, name: OLD });
});

test('projects of a shipped database keep their storage through the upgrade and a rename', async () => {
  const fixture = join(import.meta.dir, '..', 'db', 'fixtures', 'sqlite-vintages', 'v0.20.0.sql');
  const rows = [
    { id: 'named', name: OLD, cwd: join(root, 'x', 'demo'), kind: 'repo', key: OLD },
    {
      id: 'plain',
      name: 'My tool',
      cwd: join(root, 'x', 'My tool'),
      kind: 'repo',
      key: '_local/My tool',
    },
    {
      id: 'ops',
      name: 'Client Ops',
      cwd: join(root, 'x', 'ops'),
      kind: 'folder',
      key: '_folder/client-ops',
    },
  ];
  const shipped = new Database(join(root, 'home', 'archon.db'));
  shipped.exec(readFileSync(fixture, 'utf8'));
  for (const { id, name, cwd, kind } of rows)
    shipped.run(
      'INSERT INTO remote_agent_codebases (id, name, default_cwd, kind) VALUES (?, ?, ?, ?)',
      [id, name, cwd, kind]
    );
  shipped.close();

  for (const { id, key, kind } of rows) {
    const upgraded = await project(id);
    const storage = join(root, 'home', 'workspaces', key);
    expect(upgraded.storage_key).toBeNull();
    expect(storageOf(upgraded)).toBe(storage);
    const { project: renamed } = await codebases.renameCodebase(id, `renamed/${id}`);
    expect(renamed.storage_key).toBe(key);
    expect(storageOf(renamed)).toBe(storage);
    if (kind === 'repo') {
      expect(locations(upgraded)).toEqual(locations(renamed));
      expect(locations(renamed).worktrees).toBe(join(storage, 'worktrees'));
    }
  }
  expect(existsSync(join(root, 'home', 'workspaces', 'renamed'))).toBe(false);
});
