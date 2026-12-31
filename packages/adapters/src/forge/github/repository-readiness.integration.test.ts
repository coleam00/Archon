// @archon-test-isolated
/**
 * A webhook's checkout with real git and the real SQLite store: what `source/` holds while the
 * clone runs, after a kill or a refusal, and beside a `project add` of the same repository.
 */
import { afterAll, beforeEach, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { unusedOperatorDeps } from '@archon/core/test/operator-deps';
import { removeTempTree } from '@archon/paths/test-utils';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import type { ReadinessAuth } from './repository-readiness';

const root = await realpath(await mkdtemp(join(tmpdir(), 'archon-webhook-clone-')));
process.env.ARCHON_HOME = join(root, 'home');
process.env.DATABASE_URL = '';
process.env.GITHUB_URL = '';
process.env.DEFAULT_AI_ASSISTANT = 'claude';
process.env.GH_TOKEN = '';
process.env.GITHUB_TOKEN = '';
process.env.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');
process.env.GIT_CONFIG_NOSYSTEM = '1';
await writeFile(process.env.GIT_CONFIG_GLOBAL, '');

const git = await import('@archon/git');
const helperInstaller = await import('@archon/core/github-auth/credential-helper-install');
const { closeDatabase } = await import('@archon/core/db/connection');
const codebases = await import('@archon/core/db/codebases');
const { cloneRepository: projectAdd } = await import('@archon/core/handlers/clone');
const { handleCommand } = await import('@archon/core/handlers');
const { getOrCreateConversation } = await import('@archon/core/db/conversations');
const { setPlatformPolicies } = await import('@archon/core/platforms/registry');
const { getOrCreateCodebaseForRepo } = await import('./registration');
const { ensureRepoReady } = await import('./repository-readiness');
setPlatformPolicies([]);
registerBuiltinProviders();

const webUrl = 'https://github.com';
const files = ['.archon/commands/review.md', 'README.md', 'src/one.ts', 'src/two.ts'];

const realClone = git.cloneRepository;
/** Clones the local bare repository that stands in for `url`, and keeps `url` as its origin. */
const cloneFixture: typeof git.cloneRepository = async (url, target) => {
  const served = pathToFileURL(join(root, 'srv', new URL(url).pathname)).href;
  const result = await realClone(served, target);
  if (result.ok) execFileSync('git', ['-C', target, 'remote', 'set-url', 'origin', url]);
  return result;
};
const clone = spyOn(git, 'cloneRepository');
// The real one writes the helper script into the Archon home.
const helper = spyOn(helperInstaller, 'installCredentialHelper');

let count = 0;
let repo: string;
let url: string;
let source: string;

beforeEach(async () => {
  clone.mockReset();
  clone.mockImplementation(cloneFixture);
  helper.mockReset();
  helper.mockResolvedValue({ kind: 'installed', helperPath: '/helper' });

  repo = `api${++count}`;
  url = `${webUrl}/acme/${repo}.git`;
  source = join(root, 'home', 'workspaces', 'acme', repo, 'source');
  const work = join(root, 'work', repo);
  for (const file of files) {
    await mkdir(dirname(join(work, file)), { recursive: true });
    await writeFile(join(work, file), file);
  }
  const run = (...args: string[]) => execFileSync('git', ['-C', work, ...args], { stdio: 'pipe' });
  run('init', '-q', '-b', 'main');
  run('add', '.');
  run('-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-qm', 'init');
  await mkdir(join(root, 'srv', 'acme'), { recursive: true });
  run('clone', '-q', '--bare', work, join(root, 'srv', 'acme', `${repo}.git`));
});

afterAll(async () => {
  clone.mockRestore();
  helper.mockRestore();
  await closeDatabase();
  await removeTempTree(root);
});

/** Registration followed by readiness, as the webhook does. */
async function webhook(auth: ReadinessAuth = { kind: 'pat' }): Promise<string> {
  const { codebase, isNew } = await getOrCreateCodebaseForRepo(webUrl, 'acme', repo);
  await ensureRepoReady(webUrl, auth, 'acme', repo, 'main', codebase, isNew);
  return codebase.id;
}

function expectCompleteCheckout(): void {
  const read = (...args: string[]) =>
    execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' }).trim();
  // An empty prefix first: source/ is the root of its own checkout.
  expect(read('rev-parse', '--show-prefix', 'HEAD')).toMatch(/^[0-9a-f]{40}$/);
  // A tracked file that is not there yet would show as deleted.
  expect(read('status', '--porcelain')).toBe('');
  expect(read('ls-files').split('\n')).toEqual(files);
}

async function privateClones(): Promise<string[]> {
  return (await readdir(dirname(source))).filter(name => name.includes('.cloning-'));
}

test('source/.git does not exist until the webhook clone is complete', async () => {
  let shownEarly: boolean | undefined;
  clone.mockImplementation(async (...args) => {
    const result = await cloneFixture(...args);
    shownEarly = existsSync(join(source, '.git'));
    return result;
  });
  await webhook();
  expect(shownEarly).toBe(false);
  expectCompleteCheckout();
  expect(await privateClones()).toEqual([]);
});

test.each(['event', 'project add'] as const)(
  'after a webhook clone is killed midway, the next %s produces a complete checkout',
  async next => {
    // The project's storage as it stands midway, put back once the failed attempt has cleaned up.
    const storage = dirname(source);
    const midway = join(root, `midway-${repo}`);
    clone.mockImplementationOnce(async (from, target) => {
      execFileSync('git', ['init', '-q', target]);
      execFileSync('git', ['-C', target, 'remote', 'add', 'origin', from]);
      await cp(storage, midway, { recursive: true });
      return { ok: false, error: { code: 'unknown', message: 'killed' } };
    });
    await expect(webhook()).rejects.toThrow('killed');
    await rm(storage, { recursive: true });
    await rename(midway, storage);
    const { codebase } = await getOrCreateCodebaseForRepo(webUrl, 'acme', repo);

    const id = next === 'event' ? await webhook() : (await projectAdd(codebases, url)).codebaseId;
    expect(id).toBe(codebase.id);
    expectCompleteCheckout();
  }
);

test('/commands lists a project whose first webhook clone failed, once a later one cloned it', async () => {
  clone.mockResolvedValueOnce({ ok: false, error: { code: 'unknown', message: 'offline' } });
  await expect(webhook()).rejects.toThrow('offline');

  const conversation = await getOrCreateConversation('github', `acme/${repo}#1`, await webhook());
  const reply = await handleCommand(
    conversation,
    '/commands',
    { kind: 'operator' },
    unusedOperatorDeps
  );
  expect(reply).toMatchObject({
    success: true,
    message: expect.stringContaining(`review - ${join('.archon/commands', 'review.md')}`),
  });
});

test('a webhook and a project add at once end with one project and one complete checkout', async () => {
  const [webhookId, added] = await Promise.all([
    webhook().then(id => {
      expectCompleteCheckout();
      return id;
    }),
    projectAdd(codebases, url).then(result => {
      expectCompleteCheckout();
      return result;
    }),
  ]);
  expect(added).toMatchObject({ codebaseId: webhookId, defaultCwd: source });
  expect(await privateClones()).toEqual([]);
});

test('a webhook that loses the registration to a project add uses that project', async () => {
  const create = codebases.createManagedCodebase;
  let addedId: string | undefined;
  const insert = spyOn(codebases, 'createManagedCodebase').mockImplementation(async data => {
    addedId = (await projectAdd(codebases, url)).codebaseId;
    return create(data);
  });
  try {
    expect(await webhook()).toBe(addedId as string);
  } finally {
    insert.mockRestore();
  }
  expectCompleteCheckout();
});

test('a source/ that holds something else is refused and kept', async () => {
  const { codebase } = await getOrCreateCodebaseForRepo(webUrl, 'acme', repo);
  await mkdir(source, { recursive: true });
  await writeFile(join(source, 'operator.txt'), 'keep this file');
  await expect(
    ensureRepoReady(webUrl, { kind: 'pat' }, 'acme', repo, 'main', codebase, false)
  ).rejects.toThrow('Cannot verify checkout ownership');
  expect(clone).not.toHaveBeenCalled();
  expect(await readFile(join(source, 'operator.txt'), 'utf8')).toBe('keep this file');
});

test('an env token reaches git and sets up no App helper', async () => {
  process.env.GH_TOKEN = 'ghp_env';
  try {
    await webhook();
  } finally {
    process.env.GH_TOKEN = '';
  }
  expect(clone.mock.calls.map(([from, , options]) => [from, options])).toEqual([
    [url, { credentials: { username: 'x-access-token', password: 'ghp_env' } }],
  ]);
  expect(helper).not.toHaveBeenCalled();
});

test('an App clone uses the installation token and is placed only once its helper is set up', async () => {
  const auth: ReadinessAuth = {
    kind: 'app',
    provider: { getInstallationToken: async (owner, name) => `ghs_${owner}_${name}` },
  };
  helper.mockImplementationOnce(async path => {
    expect(path).toBe(clone.mock.calls[0]?.[1] as string);
    expect(existsSync(join(source, '.git'))).toBe(false);
    return { kind: 'failed', error: new Error('helper not writable') };
  });
  await expect(webhook(auth)).rejects.toThrow('helper not writable');
  expect(existsSync(join(source, '.git'))).toBe(false);
  expect(await privateClones()).toEqual([]);

  await webhook(auth);
  expectCompleteCheckout();
  expect(helper).toHaveBeenCalledTimes(2);
  const credentials = { username: 'x-access-token', password: `ghs_acme_${repo}` };
  expect(clone.mock.calls.map(([from, , options]) => [from, options])).toEqual([
    [url, { credentials }],
    [url, { credentials }],
  ]);
});
