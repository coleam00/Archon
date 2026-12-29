// @archon-test-isolated
/**
 * Doctor against a real SQLite store, real checkouts and the real GitHub plugin code over a
 * fake GitHub: the command it prints is the one the CLI then runs, word for word.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Fetch } from '@archon/adapters/forge/github/api';
import {
  githubPluginMetadata,
  handleGithubOperation,
} from '@archon/adapters/forge/github/operations';
import { getOrCreateCodebaseForRepo } from '@archon/adapters/forge/github/registration';
import * as codebases from '@archon/core/db/codebases';
import { closeDatabase, resetDatabase } from '@archon/core/db/connection';
import { registerFolder, registerRepository } from '@archon/core/handlers/clone';
import type { Codebase } from '@archon/core';
import { assertCheckoutRemote, foreignRepo } from '@archon/core/services/registration-remote';
import { createRegisteredWorktree } from '@archon/core/workflows/registered-worktree';
import { createSqlWorkflowHost } from '@archon/core/workflows/sql-host';
import type { PluginDiscovery } from '@archon/forge/discovery';
import type { ForgeRequest, ForgeResponse, PluginMetadata } from '@archon/forge/operations';
import { resolveBashPath, toRepoPath } from '@archon/git';
import { removeTempTree } from '@archon/paths/test-utils';
import { captureCli, captureCommand } from '../test-support/command';
import { doctorCommand } from './doctor';
import { checkMovedRepositories, type MovedRepositoriesDeps } from './doctor-moved-repositories';

const OLD = 'Widinglabs/sasha-demo';
const NEW = 'sasharec/sasha';
const TOKEN = 'ghp_doctorSecret123';
const inherited = { ARCHON_HOME: process.env.ARCHON_HOME, DATABASE_URL: process.env.DATABASE_URL };
let root = '';

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'archon-doctor-moved-')));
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
  execFileSync('git', ['-C', path, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    encoding: 'utf8',
  }).trim();

async function registered(name: string, remote?: string): Promise<Codebase> {
  const path = join(root, 'code', name.replace('/', '-'));
  await mkdir(path, { recursive: true });
  git(path, 'init', '-qb', 'main');
  git(path, 'commit', '-q', '--allow-empty', '-m', 'init');
  if (remote) git(path, 'remote', 'add', 'origin', remote);
  const { codebaseId } = await registerRepository(codebases, path, { name });
  const row = await codebases.getCodebase(codebaseId);
  if (!row) throw new Error('not registered');
  return row;
}

/** A forge that serves no repository identity, as an older or another forge's plugin. */
const other = {
  ...githubPluginMetadata,
  name: 'other',
  forge: 'other',
  hosts: ['forge.example'],
  remoteAliases: {},
  capabilities: ['resolve'],
} satisfies PluginMetadata;

interface World {
  /** GitHub's answer for `GET /repos/{path}`. */
  github?: Fetch;
  token?: string;
  credential?: () => Promise<NodeJS.ProcessEnv>;
  signal?: AbortSignal;
  renames?: boolean;
}

/** GitHub as it answers a read of any repository: `full_name` is `path`. */
const named =
  (path: string): Fetch =>
  async () =>
    Response.json({ full_name: path });
const status =
  (code: number): Fetch =>
  async () =>
    new Response('{}', { status: code });

function world({ github = named(NEW), token = TOKEN, ...options }: World) {
  const enterprise = { ...githubPluginMetadata, hosts: ['github.com', 'ghe.example'] };
  const plugins = [enterprise, other].map(metadata => ({
    metadata,
    command: 'unused',
    args: [],
    source: metadata.name,
    origin: 'source' as const,
  }));
  const discovery: PluginDiscovery = {
    plugins,
    unavailable: [],
    byHost: new Map(plugins.flatMap(plugin => plugin.metadata.hosts.map(host => [host, plugin]))),
    remoteAliases: new Map(),
    hostConfig: new Map(),
    pluginTokenEnv: new Map(),
  };
  const dispatch = async (
    request: ForgeRequest,
    { credentialEnv }: { credentialEnv?: NodeJS.ProcessEnv }
  ): Promise<{ response: ForgeResponse }> => {
    if (request.op === 'repo.identity' && request.repo.host === 'forge.example')
      return {
        response: {
          operationId: request.operationId,
          ok: false,
          error: { kind: 'unsupported_op', message: 'plugin other does not support repo.identity' },
        },
      };
    return {
      response: await handleGithubOperation(request, {
        token: credentialEnv?.GH_TOKEN,
        fetch: github,
      }),
    };
  };
  return async (): Promise<MovedRepositoriesDeps> => ({
    projects: await codebases.listCodebaseClaims(),
    renames: options.renames ?? true,
    signal: options.signal,
    forge: async () => ({
      userId: undefined,
      access: {
        discover: async () => discovery,
        dispatch,
        credentialEnv: options.credential ?? (async () => ({ GH_TOKEN: token })),
      },
    }),
  });
}

/** What `archon doctor` prints for this check, which never changes its exit code here. */
async function doctor(options: World = {}): Promise<string> {
  const { status: code, output } = await captureCommand({}, () =>
    doctorCommand({ checks: { moved: () => checkMovedRepositories(world(options)) } })
  );
  expect(code).toBe(0);
  return output;
}

const commandIn = (output: string): string[] =>
  output.split('\n').filter(line => line.startsWith('archon project '));

/** The arguments a shell gives `archon` for a pasted line. */
const pasted = (command: string): string[] =>
  execFileSync(resolveBashPath(), ['-c', `archon() { printf '%s\\0' "$@"; }; ${command}`], {
    encoding: 'utf8',
  })
    .split('\0')
    .slice(0, -1);

test('the printed command makes the project follow its repository, and events reach it', async () => {
  const before = await registered(OLD, `https://${TOKEN}@github.com/${OLD}`);
  // Git reads the new repository from disk, as it would from GitHub, so a worktree can fetch it.
  const forge = join(root, 'forge');
  await mkdir(join(forge, 'sasharec'), { recursive: true });
  git(root, 'clone', '-q', '--bare', before.default_cwd, join(forge, NEW));
  for (const web of ['https://github.com/', `https://${TOKEN}@github.com/`])
    git(before.default_cwd, 'config', '--add', `url.${forge}/.insteadOf`, web);

  const report = await doctor();
  expect(report).toContain(
    `! Project repositories: project "${OLD}" (${before.id}) records github.com/${OLD}, which is now github.com/${NEW}.`
  );
  expect(report).toContain('and the git remotes in');
  const [command, ...rest] = commandIn(report);
  expect(rest).toEqual([]);
  expect(await checkMovedRepositories(world({}))).toMatchObject([{ fixes: [command] }]);
  // Doctor only reads.
  expect(await codebases.getCodebase(before.id)).toEqual(before);

  const ran = await captureCli([...pasted(command ?? ''), '--cwd', before.default_cwd]);
  expect(ran).toMatchObject({ status: 0 });
  expect(JSON.parse(ran.stdout)).toEqual({
    project: { id: before.id, name: NEW },
    repository: NEW,
    remotes: ['origin'],
  });
  expect(report + ran.output).not.toContain(TOKEN);

  expect(await doctor()).toContain('✓ Project repositories: 1 recorded remote(s)');
  const [owner = '', repo = ''] = NEW.split('/');
  expect(await getOrCreateCodebaseForRepo('https://github.com', owner, repo)).toMatchObject({
    codebase: { id: before.id, storage_key: before.storage_key },
    repoPath: before.default_cwd,
    isNew: false,
  });
  expect(await codebases.listCodebaseClaims()).toHaveLength(1);

  // A run's checkout is accepted, and an event under the new name meets this project's waits.
  const after = await codebases.getCodebase(before.id);
  if (!after?.repository_url) throw new Error('The recorded remote is gone');
  await assertCheckoutRemote(after.default_cwd, after.repository_url, {});
  expect(
    await foreignRepo(after.default_cwd, { host: 'github.com', path: NEW }, {})
  ).toBeUndefined();
  const { env } = await createRegisteredWorktree(createSqlWorkflowHost().records.isolation, {
    request: {
      codebaseId: after.id,
      project: after,
      canonicalRepoPath: toRepoPath(after.default_cwd),
      workflowType: 'task',
      identifier: 'after-follow',
    },
    createdByPlatform: 'test',
  });
  expect(git(env.workingPath, 'log', '-1', '--format=%s')).toBe('init');
});

test('a rename without its repository leaves a second project for the next event', async () => {
  const { id } = await registered(OLD, `https://github.com/${OLD}`);
  await codebases.renameCodebase(id, NEW);
  const [owner = '', repo = ''] = NEW.split('/');
  const event = await getOrCreateCodebaseForRepo('https://github.com', owner, repo);
  expect(event).toMatchObject({ isNew: true, codebase: { name: `${NEW}-2` } });
  // Doctor sees both, and the project that holds the new repository blocks the move.
  const report = await doctor();
  expect(report).toContain(
    `The rename is blocked: project "${NEW}-2" (${event.codebase.id}) already has that repository`
  );
  expect(await checkMovedRepositories(world({}))).toMatchObject([
    { status: 'warn', fixes: [expect.stringContaining('How to resolve it: https://')] },
    { status: 'pass' },
  ]);
  expect(report).toContain(`project "${NEW}" (${id})`);
  expect(commandIn(report)).toEqual([]);
});

test('a project with a name of its own keeps it', async () => {
  const { id } = await registered('the operator label', `https://github.com/${OLD}`);
  const [command = ''] = commandIn(await doctor());
  const name = ['--name', 'the operator label'];
  expect(pasted(command)).toEqual([
    'project',
    'rename',
    '--project',
    id,
    ...name,
    '--repository',
    NEW,
  ]);
});

test('a taken name blocks the move too, and a store that cannot rename prints no command', async () => {
  const { id } = await registered(OLD, `https://github.com/${OLD}`);
  const files = await doctor({ renames: false });
  expect(files).toContain('that store cannot rename a project');
  expect(commandIn(files)).toEqual([]);
  const holder = await registered(NEW);
  const report = await doctor();
  expect(report).toContain(`project "${OLD}" (${id})`);
  expect(report).toContain(`project "${NEW}" (${holder.id}) already has the name "${NEW}"`);
  expect(commandIn(report)).toEqual([]);
});

test('letter case alone is no move, on github.com or another host', async () => {
  await registered(OLD, `https://github.com/${OLD}`);
  await registered('enterprise', `https://ghe.example/${OLD}`);
  const report = await doctor({ github: named(OLD.toUpperCase()) });
  expect(report).toContain('✓ Project repositories: 2 recorded remote(s)');
  expect(report).not.toContain('which is now');
});

const aborted = AbortSignal.abort(new Error('out of time'));
test.each<[string, World, string]>([
  ['unreachable', { github: status(503) }, 'HTTP 503'],
  ['refused credential', { github: status(401) }, 'HTTP 401'],
  ['deleted or unseen repository', { github: status(404) }, 'can look like this: https://'],
  ['missing credential', { credential: async () => ({}) }, 'ARCHON_FORGE_TOKEN is required'],
  [
    'credential that cannot be resolved',
    { credential: () => Promise.reject(new Error(`no installation ${TOKEN}`)) },
    'could not resolve the forge credential',
  ],
  ['deadline', { signal: aborted }, 'the check ran out of time'],
])('a forge that cannot answer is no move: %s', async (_, options, reason) => {
  await registered(OLD, `https://github.com/${OLD}`);
  const report = (await doctor(options)).split('\n').filter(line => !line.startsWith('{'));
  const text = report.join('\n');
  expect(text).toContain(
    `○ Project repositories: could not check whether these repositories moved:\n  "${OLD}": `
  );
  expect(text).toContain(reason);
  expect(text).not.toContain('which is now');
  expect(text).not.toContain(TOKEN);
});

test('a repository that cannot be found, or whose credential fails, says where to look', async () => {
  await registered(OLD, `https://github.com/${OLD}`);
  const docs = expect.stringContaining('can look like this: https://');
  expect(await checkMovedRepositories(world({ github: status(404) }))).toMatchObject([
    { status: 'skip', fixes: [docs] },
  ]);
  const failing = { credential: () => Promise.reject(new Error('no installation')) };
  expect(await checkMovedRepositories(world(failing))).toMatchObject([
    { status: 'skip', fixes: ['archon --verbose doctor', docs] },
  ]);
});

test('folders, projects with no remote and forges that cannot answer do not fail doctor', async () => {
  const folder = join(root, 'ops');
  await mkdir(folder);
  await registerFolder(codebases, folder, 'Ops');
  await registered('local');
  expect(await doctor()).toContain('○ Project repositories: no project has a recorded remote');
  await registered('elsewhere', 'https://forge.example/a/b');
  await registered('nowhere', 'https://unknown.example/a/b');
  await registered(OLD, `https://github.com/${OLD}`);
  const report = await doctor();
  expect(report).toContain('"elsewhere": plugin other does not support repo.identity');
  expect(report).toContain('"nowhere": ');
  // One project's failure does not hide another's move.
  expect(commandIn(report)).toHaveLength(1);
  expect(report).not.toContain('"local"');
});
