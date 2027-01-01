/**
 * Workflow packs from a private repository. A local server stands in for GitHub: git over HTTP
 * asks for a login, and the raw file host answers 404 for the private repository, as GitHub
 * does. The operator's sign-in is a git config file with a credential helper, so git, the
 * lookup and the installer all run for real.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { PluginCommandEnvironment } from '@archon/core/plugins/common';
import { installedPlugins } from '@archon/core/plugins/installed';
import { parsePluginRef } from '@archon/core/plugins/source';
import { removeTempTree, trackTempRoots } from '@archon/paths/test-utils';
import * as telemetry from '@archon/paths/telemetry';
import { readReceipts, receiptPath } from '@archon/plugin-manifest/store';
import { answerGitHttp, basicLogin, loginRequired } from '../test-support/git-http-backend';
import { createPluginRepo, fixtureGit } from '../test-support/plugin-fixture';
import { withPluginMutationLock } from '@archon/core/plugins/mutation-lock';
import { pluginCommand } from './plugin';
import { installPlugin } from '@archon/core/plugins/install';
import { reportInstalled } from '@archon/core/plugins/telemetry';

const TOKEN = 'ghp_workingfixturetoken0123456789abcdef';
const REJECTED = 'ghp_rejectedfixturetoken0123456789abcde';
const PACK = 'owner/private/packs/kit';
const PUBLIC_PACK = 'owner/public/packs/kit';
const FORGE = 'owner/private/plugins/forge';
const ACCESS = 'missing or private, and git has no sign-in';

const tempRoot = trackTempRoots();
let root: string;
let server: ReturnType<typeof Bun.serve>;
let v1: string;
let head: string;
/** The paths the server was asked for since the test began. */
let requests: string[] = [];
/** Status overrides for the raw file host and the git endpoint of the private repository. */
let rawStatus = 404;
let gitStatus: number | undefined;

async function answer(request: Request): Promise<Response> {
  const path = new URL(request.url).pathname;
  requests.push(path);
  const raw = /^\/raw\/owner\/(public|private)\/([0-9a-f]{40})\/(.+)$/.exec(path);
  if (raw) {
    if (raw[1] === 'private') return new Response(null, { status: rawStatus });
    const shown = Bun.spawnSync(['git', 'show', `${raw[2]}:${raw[3]}`], {
      cwd: join(root, 'work'),
    });
    return shown.exitCode === 0 ? new Response(shown.stdout) : new Response(null, { status: 404 });
  }
  const serve = (user: string): Promise<Response> =>
    answerGitHttp(request, { projectRoot: join(root, 'github'), home: root, user });
  if (path.startsWith('/owner/public.git/')) return await serve('');
  if (!path.startsWith('/owner/private.git/')) return new Response(null, { status: 404 });
  if (gitStatus !== undefined) return new Response(null, { status: gitStatus });
  const { user, password } = basicLogin(request);
  return user && password === TOKEN ? await serve(user) : loginRequired();
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'plugin-private-fixture-'));
  const work = join(root, 'work');
  await createPluginRepo(work);
  const write = async (path: string, content: string): Promise<void> => {
    await mkdir(dirname(join(work, path)), { recursive: true });
    await writeFile(join(work, path), content);
  };
  const manifest = { schemaVersion: 1, description: 'fixture' };
  await write(
    'packs/kit/archon-plugin.json',
    JSON.stringify({
      ...manifest,
      kind: 'workflow-pack',
      name: 'kit',
      entrypoints: { review: 'review/review.yaml' },
    })
  );
  await write('packs/kit/review/review.yaml', 'name: review\n# v1\n');
  await write(
    'plugins/forge/archon-plugin.json',
    JSON.stringify({ ...manifest, kind: 'forge', name: 'forge', executable: 'archon-forge-kit' })
  );
  await write('empty/README.md', 'no manifest here\n');
  await fixtureGit(work, 'add', '.');
  await fixtureGit(work, 'commit', '-qm', 'v1');
  await fixtureGit(work, 'tag', 'v1');
  v1 = await fixtureGit(work, 'rev-parse', 'HEAD');
  await write('packs/kit/review/review.yaml', 'name: review\n# v2\n');
  await fixtureGit(work, 'commit', '-qam', 'v2');
  head = await fixtureGit(work, 'rev-parse', 'HEAD');
  for (const name of ['private', 'public']) {
    const bare = join(root, 'github', 'owner', `${name}.git`);
    await fixtureGit(root, 'clone', '-q', '--bare', work, bare);
    await fixtureGit(bare, 'config', 'uploadpack.allowFilter', 'true');
  }
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: answer });
});

afterAll(async () => {
  await server.stop(true);
  await removeTempTree(root);
});

const GIT_ENV = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_PARAMETERS'] as const;
const inherited = Object.fromEntries(GIT_ENV.map(key => [key, process.env[key]]));

beforeEach(() => {
  requests = [];
  rawStatus = 404;
  gitStatus = undefined;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  // An inherited one can carry the machine's own credential helpers.
  delete process.env.GIT_CONFIG_PARAMETERS;
});

afterEach(() => {
  for (const key of GIT_ENV) {
    if (inherited[key] === undefined) delete process.env[key];
    else process.env[key] = inherited[key];
  }
});

/** Makes `config` the operator's whole git configuration. */
async function gitConfig(config: string): Promise<void> {
  const file = join(tempRoot(await mkdtemp(join(tmpdir(), 'plugin-private-git-'))), 'config');
  await writeFile(file, config);
  process.env.GIT_CONFIG_GLOBAL = file;
}

const signIn = (): Promise<void> =>
  gitConfig(
    `[credential]\n\thelper = "!f() { echo username=operator; echo password=${TOKEN}; }; f"\n`
  );
const signOut = (): Promise<void> => gitConfig('');
/** The operator's configured git URL for the fixture, with a login in it. */
const loginInUrl = (login: string): Promise<void> =>
  gitConfig(`[url "http://${login}@${server.url.host}/"]\n\tinsteadOf = ${server.url.origin}/\n`);

async function environment(): Promise<PluginCommandEnvironment> {
  const home = tempRoot(await mkdtemp(join(tmpdir(), 'plugin-private-home-')));
  return {
    configPath: join(home, 'config.yaml'),
    pluginsDir: join(home, 'plugins'),
    archonVersion: '0.11.0',
    projectDir: home,
    githubUrl: server.url.origin,
    rawUrl: `${server.url.origin}/raw`,
  };
}

/** One plugin command, with everything it printed on either stream. */
async function run(
  env: PluginCommandEnvironment,
  subcommand: string,
  target?: string,
  options: { updates?: boolean; json?: boolean } = {}
): Promise<{ code: number; output: string }> {
  const lines: string[] = [];
  const spies = (['log', 'warn', 'error'] as const).map(method =>
    spyOn(console, method).mockImplementation((...args: unknown[]) => {
      lines.push(args.join(' '));
    })
  );
  const write = spyOn(process.stdout, 'write').mockImplementation(((
    text: string,
    done?: (error?: Error) => void
  ) => {
    lines.push(text);
    done?.();
    return true;
  }) as typeof process.stdout.write);
  try {
    const code = await pluginCommand(subcommand, target ? [target] : [], env, options);
    return { code, output: lines.join('\n') };
  } finally {
    write.mockRestore();
    for (const spy of spies) spy.mockRestore();
  }
}

const updateOf = async (env: PluginCommandEnvironment, id: string): Promise<unknown> =>
  (await installedPlugins(env, { updates: true })).plugins.find(plugin => plugin.id === id)?.update;

test('a private pack is checked, installed, listed and removed at the default branch', async () => {
  await signIn();
  const env = await environment();
  expect((await run(env, 'check', PACK)).code).toBe(0);
  const added = await run(env, 'add', PACK);
  expect(added.code).toBe(0);
  expect(added.output).toContain('owner/kit:review');
  const [receipt] = await readReceipts(env.pluginsDir);
  expect(receipt).toMatchObject({ id: PACK, commit: head });
  expect(receipt).not.toHaveProperty('tag');
  expect((await run(env, 'list')).output).toContain(PACK);
  expect(await updateOf(env, PACK)).toEqual({ state: 'current' });

  const file = receiptPath(env.pluginsDir, PACK);
  await writeFile(file, JSON.stringify({ ...receipt, commit: v1 }));
  expect(await updateOf(env, PACK)).toEqual({ state: 'available', commit: head });
  expect((await run(env, 'remove', PACK)).code).toBe(0);
  expect(await readReceipts(env.pluginsDir)).toEqual([]);
});

test('a private pack at a tag is checked, installed and updated to the default branch', async () => {
  await signIn();
  const env = await environment();
  expect((await run(env, 'check', `${PACK}@v1`)).code).toBe(0);
  expect((await run(env, 'add', `${PACK}@v1`)).code).toBe(0);
  expect((await readReceipts(env.pluginsDir))[0]).toMatchObject({
    id: PACK,
    tag: 'v1',
    commit: v1,
  });
  expect(await updateOf(env, PACK)).toEqual({ state: 'pinned' });
  expect((await run(env, 'update', PACK)).code).toBe(0);
  const [updated] = await readReceipts(env.pluginsDir);
  expect(updated).toMatchObject({ id: PACK, commit: head });
  expect(updated).not.toHaveProperty('tag');
});

test('without a sign-in every lookup says so, and an outage is not called that', async () => {
  await signIn();
  const env = await environment();
  await run(env, 'add', PACK);
  await signOut();
  const fresh = await environment();
  const lookups = [
    [fresh, 'add', PACK],
    [fresh, 'add', `${PACK}@v1`],
    [fresh, 'check', PACK],
    [env, 'update', PACK],
  ] as const;
  for (const [from, command, target] of lookups) {
    const refused = await run(from, command, target);
    expect(refused.code).toBe(1);
    expect(refused.output).toContain(ACCESS);
  }
  gitStatus = 500;
  for (const [from, command, target] of lookups) {
    const failed = await run(from, command, target);
    expect(failed.code).toBe(1);
    expect(failed.output).not.toContain(ACCESS);
    expect(failed.output).toContain('500');
  }
});

test('a readable repository without a manifest is not reported as missing access', async () => {
  await signIn();
  const refused = await run(await environment(), 'add', 'owner/private/empty');
  expect(refused.code).toBe(1);
  expect(refused.output).toContain('can be read, but it has no empty/archon-plugin.json');
});

test('an install says whether it was read without the sign-in', async () => {
  await signIn();
  const env = await environment();
  const readAnonymously = async (id: string, mode: 'install' | 'update'): Promise<boolean> => {
    const log = spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const install = () => installPlugin(parsePluginRef(id), mode, env);
      return (await withPluginMutationLock(env.pluginsDir, install)).readAnonymously;
    } finally {
      log.mockRestore();
    }
  };
  expect(await readAnonymously(`${PACK}@v1`, 'install')).toBe(false);
  expect(await readAnonymously(PACK, 'update')).toBe(false);
  await run(env, 'remove', PACK);
  expect(await readAnonymously(`${PUBLIC_PACK}@v1`, 'install')).toBe(true);
  expect(await readAnonymously(PUBLIC_PACK, 'update')).toBe(true);
});

test('telemetry gets only a plugin that was read without a sign-in', () => {
  const capture = spyOn(telemetry, 'capturePluginInstalled').mockImplementation(() => undefined);
  const plugin = { pluginId: PACK, kind: 'workflow-pack', action: 'add' } as const;
  try {
    reportInstalled({ ...plugin, readAnonymously: false }, {});
    expect(capture).not.toHaveBeenCalled();
    reportInstalled({ ...plugin, readAnonymously: true }, {});
    expect(capture.mock.calls).toEqual([[plugin]]);
  } finally {
    capture.mockRestore();
  }
});

test('a process without the sign-in reports that update as unknown and still answers the others', async () => {
  await signOut();
  const env = await environment();
  // One owner's packs cannot share a name, so the private pack gets a written receipt.
  await run(env, 'add', PUBLIC_PACK);
  const [receipt] = await readReceipts(env.pluginsDir);
  const file = receiptPath(env.pluginsDir, PACK);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ ...receipt, id: PACK }));

  expect(await updateOf(env, PUBLIC_PACK)).toEqual({ state: 'current' });
  expect(await updateOf(env, PACK)).toMatchObject({
    state: 'unknown',
    reason: expect.stringContaining(ACCESS),
  });
  const row = (await run(env, 'list', undefined, { updates: true })).output;
  expect(row).toContain('gh auth setup-git');
});

test('an executable plugin in a private repository is refused before any release lookup', async () => {
  await signIn();
  const env = await environment();
  const refused = await run(env, 'add', FORGE);
  expect(refused.code).toBe(1);
  expect(refused.output).toContain('Only workflow packs');
  expect(requests.filter(path => path.includes('/releases/'))).toEqual([]);

  // Installed while the repository was public: its latest release is what fails now.
  const file = receiptPath(env.pluginsDir, FORGE);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(
    file,
    JSON.stringify({
      schemaVersion: 1,
      id: FORGE,
      manifest: {
        schemaVersion: 1,
        kind: 'forge',
        name: 'forge',
        description: 'fixture',
        executable: 'archon-forge-kit',
      },
      tag: 'v1',
      commit: v1,
      installedAt: new Date().toISOString(),
      files: [{ path: 'archon-forge-kit', sha256: 'a'.repeat(64) }],
    })
  );
  expect(await readReceipts(env.pluginsDir)).toHaveLength(1);
  const update = await run(env, 'update', FORGE);
  expect(update.code).toBe(1);
  expect(update.output).toContain('Only workflow packs');
});

test('a rate limit on the manifest is an unreadable manifest, not a private repository', async () => {
  await signIn();
  rawStatus = 429;
  const refused = await run(await environment(), 'add', PACK);
  expect(refused.code).toBe(1);
  expect(refused.output).toContain('429');
  // `ls-remote` posts once for the refs; a git read of the manifest would fetch.
  expect(requests.filter(path => path.endsWith('/info/refs')).length).toBeLessThanOrEqual(2);
});

test('a token in a configured git URL is never shown', async () => {
  await signIn();
  const env = await environment();
  await run(env, 'add', PACK);
  // As the user name, git repeats it in its own message.
  await loginInUrl(REJECTED);
  for (const [command, target] of [
    ['add', 'owner/private/other'],
    ['check', PACK],
    ['update', PACK],
    ['list', undefined],
  ] as const) {
    const { output } = await run(env, command, target, { updates: true, json: command === 'list' });
    expect(output).toContain(ACCESS);
    expect(output).not.toContain(REJECTED);
  }

  await loginInUrl(`operator:${TOKEN}`);
  const fresh = await environment();
  const added = await run(fresh, 'add', PACK);
  expect(added.code).toBe(0);
  expect(added.output).not.toContain(TOKEN);
  expect(await readFile(receiptPath(fresh.pluginsDir, PACK), 'utf8')).not.toContain(TOKEN);
});

test('a refused install asks nobody for a login', async () => {
  const dir = tempRoot(await mkdtemp(join(tmpdir(), 'plugin-private-askpass-')));
  const asked = join(dir, 'asked').replaceAll('\\', '/');
  const askpass = join(dir, 'askpass.sh').replaceAll('\\', '/');
  await writeFile(askpass, `#!/bin/sh\necho asked >> '${asked}'\necho nobody\n`);
  await chmod(askpass, 0o755);
  await gitConfig(`[core]\n\taskPass = ${askpass}\n`);
  expect((await run(await environment(), 'add', PACK)).output).toContain(ACCESS);
  expect(existsSync(asked)).toBe(false);
});
