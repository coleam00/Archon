// @archon-test-isolated
/**
 * A project follows a repository its forge renamed: one real SQLite store and real checkouts,
 * because what must hold is that the recorded remote and the checkout's git remotes agree
 * whenever the command stops.
 */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as gitPackage from '@archon/git';
import { chooseRemote, toRepoPath } from '@archon/git';
import { holdPreviousRemote, PREVIOUS_REMOTE } from '@archon/git/remote-urls';
import { removeTempTree } from '@archon/paths/test-utils';
import * as codebases from '../db/codebases';
import { closeDatabase, getDatabase, resetDatabase } from '../db/connection';
import { registerFolder, registerRepository } from '../handlers/clone';
import type { Codebase } from '../schemas/codebase';
import { assertCheckoutRemote } from '../services/registration-remote';

const OLD = 'Widinglabs/sasha-demo';
const NEW = 'sasharec/sasha';
const inherited = { ARCHON_HOME: process.env.ARCHON_HOME, DATABASE_URL: process.env.DATABASE_URL };
let root = '';

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'archon-project-follow-')));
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

const git = (path: string, ...args: string[]): string =>
  execFileSync('git', ['-C', path, ...args], { encoding: 'utf8' }).trim();

async function project(id: string): Promise<Codebase> {
  const row = await codebases.getCodebase(id);
  if (!row) throw new Error(`No project ${id}`);
  return row;
}

/** A registered checkout whose remotes are `remotes`, by name. */
async function registered(name: string, remotes: Record<string, string>): Promise<Codebase> {
  const path = join(root, 'code', name.replace('/', '-'));
  await mkdir(path, { recursive: true });
  git(path, 'init', '-qb', 'main');
  for (const [remote, url] of Object.entries(remotes)) git(path, 'remote', 'add', remote, url);
  return project((await registerRepository(codebases, path, { name })).codebaseId);
}

const remotesOf = (row: Codebase): string => git(row.default_cwd, 'remote', '-v');

test('the recorded remote and every git remote that matches it follow; the rest stay', async () => {
  const before = await registered(OLD, {
    origin: `https://github.com/${OLD}.git`,
    ssh: `git@github.com:widinglabs/SASHA-demo.git`,
    fork: 'https://github.com/someone/sasha-demo',
  });
  git(before.default_cwd, 'remote', 'set-url', '--push', 'origin', `ssh://git@github.com/${OLD}`);
  git(before.default_cwd, 'config', 'url.git@github.com:.insteadOf', 'gh:');
  git(before.default_cwd, 'remote', 'add', 'short', `gh:${OLD}`);

  const { project: after, remotes } = await codebases.renameCodebase(before.id, NEW, NEW);

  expect(after).toEqual({
    ...before,
    name: NEW,
    repository_url: `https://github.com/${NEW}.git`,
    updated_at: after.updated_at,
  });
  expect(remotes.sort()).toEqual(['origin', 'short', 'ssh']);
  expect(git(before.default_cwd, 'config', '--get-regexp', '^remote\\..*url$').split('\n')).toEqual(
    [
      `remote.origin.url https://github.com/${NEW}.git`,
      `remote.origin.pushurl ssh://git@github.com/${NEW}`,
      `remote.ssh.url git@github.com:${NEW}.git`,
      'remote.fork.url https://github.com/someone/sasha-demo',
      `remote.short.url gh:${NEW}`,
    ]
  );
  // Without a repository, a rename changes the name alone.
  const renamed = await codebases.renameCodebase(before.id, 'sasha');
  expect(renamed.project.repository_url).toBe(after.repository_url);
  expect(renamed.remotes).toEqual([]);
});

/** Whether one git call writes config: the steps a follow can stop between. */
const writesConfig = (args: string[]): boolean =>
  args.includes('--local') && !args.some(arg => arg.startsWith('--get'));

// A sole remote not called `origin` is the hard case: a second one would make it ambiguous.
const SOLE = 'upstream';
for (const stop of [1, 2, 3, 4, 5, 'commit'] as const)
  test(`a follow stopped after ${stop === 'commit' ? 'its row write' : `git write ${String(stop)}`} keeps ${SOLE} usable, and repeating it finishes`, async () => {
    const { id, default_cwd: cwd } = await registered(OLD, {
      [SOLE]: `https://github.com/${OLD}`,
    });
    git(cwd, 'remote', 'set-url', '--push', SOLE, `git@github.com:${OLD}`);
    const run = gitPackage.execFileAsync;
    const db = getDatabase();
    const transact = db.withTransaction.bind(db);
    let writes = 0;
    const gitStop = spyOn(gitPackage, 'execFileAsync').mockImplementation(
      async (file, args, options) => {
        const output = await run(file, args, options);
        if (writesConfig(args) && ++writes === stop) throw new Error('stopped');
        return output;
      }
    );
    const commitStop = spyOn(db, 'withTransaction').mockImplementation((body, options) =>
      transact(async query => {
        const result = await body(query);
        if (stop === 'commit') throw new Error('stopped');
        return result;
      }, options)
    );
    try {
      // The last git write only cleans up, after the follow is recorded.
      const follow = codebases.renameCodebase(id, NEW, NEW);
      if (stop === 5) await follow;
      else await expect(follow).rejects.toThrow('stopped');
    } finally {
      gitStop.mockRestore();
      commitStop.mockRestore();
    }
    const recorded = (await project(id)).repository_url;
    expect(recorded).toBe(`https://github.com/${stop === 5 ? NEW : OLD}`);
    await assertCheckoutRemote(cwd, recorded ?? '');
    expect(await chooseRemote(toRepoPath(cwd))).toEqual({ kind: 'remote', name: SOLE });

    await codebases.renameCodebase(id, NEW, NEW);

    expect(await project(id)).toMatchObject({
      name: NEW,
      repository_url: `https://github.com/${NEW}`,
    });
    expect(remotesOf(await project(id)).split('\n')).toEqual([
      `${SOLE}\thttps://github.com/${NEW} (fetch)`,
      `${SOLE}\tgit@github.com:${NEW} (push)`,
    ]);
  });

test('a repeat finishes when only the clean-up was lost', async () => {
  const { id, default_cwd: cwd } = await registered(OLD, { origin: `https://github.com/${OLD}` });
  await codebases.renameCodebase(id, NEW, NEW);
  await holdPreviousRemote(cwd, `https://github.com/${OLD}`);
  await codebases.renameCodebase(id, NEW, NEW);
  expect(git(cwd, 'remote')).toBe('origin');
});

test('a name or repository another project holds blocks the follow, and nothing changes', async () => {
  const old = await registered(OLD, { origin: `https://github.com/${OLD}` });
  const holder = await registered('second', { origin: `git@github.com:${NEW}.git` });
  const before = remotesOf(old);
  await expect(codebases.renameCodebase(old.id, NEW, NEW)).rejects.toThrow(
    'Project "second" already holds the repository sasharec/sasha'
  );
  await expect(codebases.renameCodebase(old.id, 'Second', 'other/repo')).rejects.toBeInstanceOf(
    codebases.CodebaseNameTakenError
  );
  expect(await project(old.id)).toEqual(old);
  expect(await project(holder.id)).toEqual(holder);
  expect(remotesOf(old)).toBe(before);
});

test('a follow that would leave the project unusable is refused, and nothing changes', async () => {
  const refused = async (row: Codebase, reason: string, repository = NEW): Promise<void> => {
    const config = row.kind === 'repo' ? git(row.default_cwd, 'config', '--local', '--list') : '';
    await expect(codebases.renameCodebase(row.id, NEW, repository)).rejects.toThrow(reason);
    expect(await project(row.id)).toEqual(row);
    if (row.kind === 'repo')
      expect(git(row.default_cwd, 'config', '--local', '--list')).toBe(config);
  };
  const row = await registered(OLD, { origin: `https://github.com/${OLD}` });
  for (const repository of ['https://github.com/a/b', 'a/../b', 'a/b.git', 'a//b', 'a b/c'])
    await refused(row, 'cannot be pointed at', repository);

  git(row.default_cwd, 'remote', 'add', PREVIOUS_REMOTE, 'https://github.com/mine/own');
  await refused(row, `has a git remote named ${PREVIOUS_REMOTE}`);
  git(row.default_cwd, 'remote', 'remove', PREVIOUS_REMOTE);

  // The rewrite holds the owner, so a replaced path would lead somewhere else.
  git(row.default_cwd, 'config', 'url.https://github.com/Widinglabs/.insteadOf', 'work:');
  git(row.default_cwd, 'remote', 'add', 'work', 'work:sasha-demo');
  await refused(row, 'remote.work.url');
  git(row.default_cwd, 'remote', 'remove', 'work');

  git(row.default_cwd, 'remote', 'set-url', 'origin', 'https://github.com/un/related');
  await refused(row, 'Cannot verify checkout ownership');

  // The operator already changed the git remote by hand: only the record follows.
  git(row.default_cwd, 'remote', 'set-url', 'origin', `https://github.com/${NEW}`);
  expect((await codebases.renameCodebase(row.id, NEW, NEW)).remotes).toEqual([]);

  const local = await registered('local', {});
  await refused(local, 'has no recorded remote');
  const folder = join(root, 'ops');
  await mkdir(folder);
  await refused(
    await project((await registerFolder(codebases, folder, 'Ops')).codebaseId),
    'is a folder project'
  );
  const gone = await registered('gone', { origin: 'https://github.com/acme/gone' });
  await rm(gone.default_cwd, { recursive: true });
  await expect(codebases.renameCodebase(gone.id, 'gone', 'acme/kept')).rejects.toThrow(
    'checkout is missing'
  );
  expect(await project(gone.id)).toEqual(gone);
});

test('a login in the remotes stays in them and out of a failure', async () => {
  const token = 'ghp_followSecret123';
  const url = `https://x-access-token:${token}@github.com/${OLD}`;
  const row = await registered(OLD, { origin: url });
  await getDatabase().query('UPDATE remote_agent_codebases SET repository_url = $1', [url]);
  // Git takes this lock before it writes, so the first write fails as a real one would.
  const lock = join(row.default_cwd, '.git', 'config.lock');
  await Bun.write(lock, '');
  const failure = await codebases.renameCodebase(row.id, NEW, NEW).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect(Bun.inspect(failure)).not.toContain(token);
  await rm(lock);
  await codebases.renameCodebase(row.id, NEW, NEW);
  expect(git(row.default_cwd, 'remote', 'get-url', 'origin')).toBe(url.replace(OLD, NEW));
});
