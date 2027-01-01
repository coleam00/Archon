import { changePlugin } from '@archon/core/plugins/change';
import { captureCommand, captureWorkflowCommand } from '../test-support/command';
import { registerFolder } from '@archon/core/handlers/clone';
import { createPluginRepo, pluginFolderEntries } from '../test-support/plugin-fixture';
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import * as telemetry from '@archon/paths/telemetry';
import { isPackReceipt, packRevision } from '@archon/plugin-manifest';
import { installedWorkflowName, listInstalledPacks } from '@archon/workflows/workflow-source';
import { reportInstalled } from '@archon/core/plugins/telemetry';
import { packTreePath, readReceipts, receiptPath } from '@archon/plugin-manifest/store';
import { removeTempTree, trackTempRoots } from '@archon/paths/test-utils';
import { pluginCommand } from './plugin';
import type { PluginCommandEnvironment } from '@archon/core/plugins/common';

// One real git repository of workflow packs stands in for GitHub. The installer
// resolves and fetches it with git over a file URL (`<root>/owner/packs.git`), exactly
// the path it takes against github.com; a small HTTP server answers the raw
// manifest reads with `git show`. Trees git would never produce from a working
// directory (links, escaping or Windows-unsafe names) are built with plumbing and
// tagged, so every refusal is exercised against real git output.

const tempRoot = trackTempRoots();
const ID = 'owner/packs/packs/review-kit';
const TREE_FILES = [
  '.shared/util.ts',
  'archon-plugin.json',
  'helper/helper.yaml',
  'receipt.json',
  'review/commands/scope.md',
  'review/review.yaml',
  'review/scripts/check.ts',
];

let root: string;
let repo: string;
let server: ReturnType<typeof Bun.serve>;
const commits = new Map<string, string>();

const manifest = (name: string, entrypoints: Record<string, string>): string =>
  `${JSON.stringify({ schemaVersion: 1, kind: 'workflow-pack', name, description: 'fixture', entrypoints }, null, 2)}\n`;

function git(args: string[], input?: string): string {
  const result = Bun.spawnSync(
    ['git', '-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args],
    { cwd: repo, stdin: input === undefined ? 'ignore' : new TextEncoder().encode(input) }
  );
  if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

async function write(path: string, content: string): Promise<void> {
  await mkdir(dirname(join(repo, path)), { recursive: true });
  await writeFile(join(repo, path), content);
}

type Tree = { [name: string]: Tree | { mode: string; oid: string } };

/** Commit a tree built with `git mktree`, which accepts entry names a checkout never would. */
function commitTree(entries: Record<string, { mode: string; oid: string }>, tag: string): void {
  const tree: Tree = {};
  for (const [path, entry] of Object.entries(entries)) {
    const parts = path.split('/');
    let node = tree;
    for (const part of parts.slice(0, -1)) node = (node[part] ??= {}) as Tree;
    node[parts[parts.length - 1]] = entry;
  }
  const build = (node: Tree): string =>
    git(
      ['mktree'],
      Object.entries(node)
        .map(([name, child]) =>
          'mode' in child && typeof child.mode === 'string'
            ? `${child.mode} ${child.mode === '160000' ? 'commit' : 'blob'} ${String(child.oid)}\t${name}\n`
            : `040000 tree ${build(child as Tree)}\t${name}\n`
        )
        .join('')
    );
  const commit = git(['commit-tree', build(tree), '-m', tag]);
  git(['tag', tag, commit]);
  commits.set(tag, commit);
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'plugin-pack-fixture-'));
  repo = join(root, 'owner', 'packs.git');
  await createPluginRepo(repo);
  await write('README.md', 'not part of any plugin\n');
  const kit = 'packs/review-kit';
  await write(
    `${kit}/archon-plugin.json`,
    manifest('review-kit', { review: 'review/review.yaml' })
  );
  await write(`${kit}/review/review.yaml`, 'name: review\n# v1\n');
  await write(`${kit}/review/commands/scope.md`, 'Scope the change.\n');
  await write(`${kit}/review/scripts/check.ts`, 'console.log("ok");\n');
  await write(`${kit}/helper/helper.yaml`, 'name: helper\n');
  await write(`${kit}/.shared/util.ts`, 'export const util = 1;\n');
  // A pack may hold a file named like a receipt; it must never be read as one.
  await write(`${kit}/receipt.json`, '{"not": "a receipt"}\n');
  await write(
    'packs/review-kit-fork/archon-plugin.json',
    manifest('review-kit', { review: 'review/review.yaml' })
  );
  await write('packs/review-kit-fork/review/review.yaml', 'name: review\n');
  await write('packs/missing/archon-plugin.json', manifest('missing', { go: 'go/go.yaml' }));
  await write('packs/crowded/archon-plugin.json', manifest('crowded', { go: 'go/go.yaml' }));
  await write('packs/crowded/go/go.yaml', 'name: go\n');
  await write('packs/crowded/go/other.yml', 'name: other\n');
  await write('packs/grouped/archon-plugin.json', manifest('grouped', { go: 'flows/go/go.yaml' }));
  await write('packs/grouped/flows/go/go.yaml', 'name: go\n');
  await write('packs/grouped/steps/a/block.yaml', 'name: step-a\n');
  await write('packs/grouped/.pack/pack.yaml', 'groups: [flows, steps]\n');
  // A declared group the tree lacks, with no entrypoint in it.
  await write('packs/gappy/archon-plugin.json', manifest('gappy', { go: 'flows/go/go.yaml' }));
  await write('packs/gappy/flows/go/go.yaml', 'name: go\n');
  await write('packs/gappy/.pack/pack.yaml', 'groups: [flows, missing]\n');
  git(['add', '.']);
  git(['update-index', '--chmod=+x', `${kit}/review/scripts/check.ts`]);
  git(['commit', '-q', '-m', 'v1']);
  git(['tag', 'v1']);
  commits.set('v1', git(['rev-parse', 'HEAD']));
  await write(`${kit}/review/review.yaml`, 'name: review\n# v2\n');
  git(['add', `${kit}/review/review.yaml`]);
  git(['commit', '-q', '-m', 'v2']);
  commits.set('head', git(['rev-parse', 'HEAD']));
  git(['tag', 'v2']);

  // Crafted trees, each a valid review-kit pack plus one entry. Tags only: the
  // default branch head stays the ordinary v2 commit.
  const blob = (content: string): { mode: string; oid: string } => ({
    mode: '100644',
    oid: git(['hash-object', '-w', '--stdin'], content),
  });
  const pack = {
    'packs/review-kit/archon-plugin.json': blob(
      manifest('review-kit', { review: 'review/review.yaml' })
    ),
    'packs/review-kit/review/review.yaml': blob('name: review\n'),
  };
  const link = { mode: '120000', oid: git(['hash-object', '-w', '--stdin'], '../../README.md') };
  commitTree({ ...pack, 'packs/review-kit/review/readme': link }, 'crafted-symlink');
  commitTree(
    { ...pack, 'packs/review-kit/vendor': { mode: '160000', oid: commits.get('v1') ?? '' } },
    'crafted-submodule'
  );
  commitTree({ ...pack, 'packs/review-kit/review/../../evil.txt': blob('x') }, 'crafted-escape');
  commitTree(
    { ...pack, 'packs/review-kit/review/..\\..\\evil.cmd': blob('x') },
    'crafted-backslash'
  );
  commitTree({ ...pack, 'packs/review-kit/review/C:evil': blob('x') }, 'crafted-colon');
  commitTree({ ...pack, 'elsewhere/notes:file\\x.txt': blob('x') }, 'crafted-outside');
  commitTree(
    {
      ...pack,
      'packs/review-kit/archon-plugin.json': blob(
        `${JSON.stringify({
          schemaVersion: 1,
          kind: 'workflow-pack',
          name: 'review-kit',
          description: 'fixture',
          compatibility: { archon: '>=99.0.0' },
          entrypoints: { review: 'review/review.yaml' },
        })}\n`
      ),
    },
    'crafted-compat'
  );
  const skillManifest = blob(
    `${JSON.stringify({
      schemaVersion: 1,
      kind: 'workflow-pack',
      name: 'review-kit',
      description: 'fixture',
      entrypoints: { review: 'review/review.yaml' },
      skill: { name: 'review-kit', path: 'skill' },
    })}\n`
  );
  commitTree(
    {
      ...pack,
      'packs/review-kit/archon-plugin.json': skillManifest,
      'packs/review-kit/skill/SKILL.md': blob('# Review kit\n'),
    },
    'crafted-skill'
  );
  commitTree(
    {
      ...pack,
      'packs/review-kit/archon-plugin.json': skillManifest,
      'packs/review-kit/skill/notes.md': blob('no SKILL.md here\n'),
    },
    'crafted-skill-missing'
  );
  // The pack's own attributes ask for CRLF endings and `$Id$` expansion on checkout.
  commitTree(
    {
      ...pack,
      'packs/review-kit/.gitattributes': blob('* text eol=crlf ident\n'),
      'packs/review-kit/review/review.yaml': blob('name: review\n# $Id$\n'),
    },
    'crafted-attributes'
  );

  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const path = decodeURIComponent(new URL(request.url).pathname);
      const raw = /^\/raw\/owner\/packs\/([0-9a-f]{40})\/(.+)$/.exec(path);
      if (!raw) return new Response(null, { status: 404 });
      const shown = Bun.spawnSync(['git', 'show', `${raw[1]}:${raw[2]}`], { cwd: repo });
      return shown.exitCode === 0
        ? new Response(shown.stdout)
        : new Response(null, { status: 404 });
    },
  });
});

afterAll(async () => {
  await server.stop(true);
  await removeTempTree(root);
});

async function environment(): Promise<PluginCommandEnvironment> {
  const home = tempRoot(await mkdtemp(join(tmpdir(), 'plugin-pack-home-')));
  return {
    configPath: join(home, 'config.yaml'),
    pluginsDir: join(home, 'plugins'),
    archonVersion: '0.11.0',
    projectDir: join(home, 'project'),
    // `file:///C:/...` on Windows; git reads a file URL the same way it reads https.
    githubUrl: pathToFileURL(root).href,
    rawUrl: `${server.url.origin}/raw`,
  };
}

async function run(
  env: PluginCommandEnvironment,
  subcommand: string,
  target?: string
): Promise<{ code: number; out: string; err: string }> {
  const log = spyOn(console, 'log').mockImplementation(() => undefined);
  const error = spyOn(console, 'error').mockImplementation(() => undefined);
  const warning = spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    const code = await pluginCommand(subcommand, target ? [target] : [], env);
    return {
      code,
      out: log.mock.calls.map(call => call.join(' ')).join('\n'),
      err: [...error.mock.calls, ...warning.mock.calls].map(call => call.join(' ')).join('\n'),
    };
  } finally {
    log.mockRestore();
    error.mockRestore();
    warning.mockRestore();
  }
}

/** `archon plugin list --json`, parsed. */
async function listed(
  env: PluginCommandEnvironment,
  options: { updates?: boolean } = {}
): Promise<{ plugins: Record<string, unknown>[] }> {
  let written = '';
  const write = spyOn(process.stdout, 'write').mockImplementation(((
    text: string,
    done: (error?: Error) => void
  ) => {
    written += text;
    done();
    return true;
  }) as typeof process.stdout.write);
  try {
    expect(await pluginCommand('list', [], env, { ...options, json: true })).toBe(0);
  } finally {
    write.mockRestore();
  }
  return JSON.parse(written) as { plugins: Record<string, unknown>[] };
}

/** Every file under a directory with a digest, to prove a failure wrote nothing. */
async function snapshot(dir: string): Promise<Record<string, string>> {
  let entries: string[];
  try {
    entries = await pluginFolderEntries(dir);
  } catch {
    return {};
  }
  const files: Record<string, string> = {};
  for (const entry of entries) {
    try {
      files[entry.split('\\').join('/')] = createHash('sha256')
        .update(await readFile(join(dir, entry)))
        .digest('hex');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EISDIR') throw error;
    }
  }
  return files;
}

const commit = (name: string): string => commits.get(name) ?? '';

describe('archon plugin: workflow packs', () => {
  test('installs the default branch head as one complete tree, then updates, lists and removes it', async () => {
    const env = await environment();
    const installed = await run(env, 'add', ID);
    expect(installed.err).toBe('');
    expect(installed.out).toContain(`default branch (commit ${commit('head')})`);
    expect(installed.out).toContain('owner/review-kit:review');

    const tree = packTreePath(env.pluginsDir, ID, commit('head'));
    expect(Object.keys(await snapshot(tree))).toEqual(TREE_FILES);
    expect(await readFile(join(tree, 'review/review.yaml'), 'utf8')).toContain('# v2');
    if (process.platform !== 'win32') {
      expect((await stat(join(tree, 'review/scripts/check.ts'))).mode & 0o111).not.toBe(0);
      expect((await stat(join(tree, 'review/review.yaml'))).mode & 0o111).toBe(0);
    }
    // The pack's own `receipt.json` sits outside the receipts tree, and nothing of
    // the fetch is left behind.
    const receipts = await readReceipts(env.pluginsDir);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ id: ID, commit: commit('head') });
    expect(receipts[0]).not.toHaveProperty('tag');
    expect((await readdir(env.pluginsDir)).sort()).toEqual([
      '.mutation-lock.db',
      'installed',
      'packs',
    ]);
    expect((await run(env, 'list')).out).toBe(
      `${ID}  workflow-pack  -  ${commit('head').slice(0, 12)}  archon any`
    );

    const updated = await run(env, 'update', `${ID}@v1`);
    expect(updated.err).toBe('');
    expect(updated.out).toContain(`(commit ${commit('head')}) -> v1 (commit ${commit('v1')})`);
    const v1Tree = packTreePath(env.pluginsDir, ID, commit('v1'));
    expect(await readFile(join(v1Tree, 'review/review.yaml'), 'utf8')).toContain('# v1');
    expect(await snapshot(tree)).toEqual({});

    const before = await snapshot(env.pluginsDir);
    const again = await run(env, 'update', `${ID}@v1`);
    expect(again.out).toContain('is already at v1');
    expect(await snapshot(env.pluginsDir)).toEqual(before);

    const removed = await run(env, 'remove', ID);
    expect(removed.code).toBe(0);
    expect(await snapshot(env.pluginsDir)).toEqual({});
  });

  test('a running server uses and drops a workflow pack without a restart', async () => {
    const env = await environment();
    expect((await changePlugin('add', ID, env)).needsRestart).toBe(false);
    expect((await changePlugin('remove', ID, env)).needsRestart).toBe(false);
  });

  test('list --updates says what update would install, and list alone never asks', async () => {
    const env = await environment();
    const offline = { ...env, githubUrl: 'file:///nowhere', rawUrl: 'http://127.0.0.1:1' };
    const update = async (from: PluginCommandEnvironment): Promise<unknown> =>
      (await listed(from, { updates: true })).plugins[0]?.update;

    await run(env, 'add', ID);
    expect(await update(env)).toEqual({ state: 'current' });
    expect((await listed(offline)).plugins[0]).not.toHaveProperty('update');
    expect(await update(offline)).toMatchObject({ state: 'unknown' });

    // An install from the default branch at an earlier commit.
    const receipt = JSON.parse(await readFile(receiptPath(env.pluginsDir, ID), 'utf8')) as object;
    await writeFile(
      receiptPath(env.pluginsDir, ID),
      JSON.stringify({ ...receipt, commit: commit('v1') })
    );
    expect(await update(env)).toEqual({ state: 'available', commit: commit('head') });

    // A tag is the operator's choice, whatever the default branch holds.
    await run(env, 'update', `${ID}@v1`);
    expect(await update(offline)).toEqual({ state: 'pinned' });
  });

  // An update that changes nothing is settled from `ls-remote` alone: fetching the
  // repository at depth 1 costs its whole checkout size, once per idempotent update.
  test('an update that keeps the installed commit never fetches', async () => {
    const env = await environment();
    expect((await run(env, 'add', `${ID}@v2`)).code).toBe(0);
    const trace = join(env.pluginsDir, '..', 'git-trace.log');
    for (const target of [`${ID}@v2`, ID]) {
      await writeFile(trace, '');
      process.env.GIT_TRACE = trace;
      let result: Awaited<ReturnType<typeof run>>;
      try {
        result = await run(env, 'update', target);
      } finally {
        delete process.env.GIT_TRACE;
      }
      expect(result.err).toBe('');
      const commands = await readFile(trace, 'utf8');
      expect(commands).toContain('ls-remote');
      expect(commands).not.toMatch(/built-in: git (?:.* )?fetch /);
    }
  });

  test('an update that keeps the installed commit still refuses an incompatible Archon', async () => {
    const env = await environment();
    const newer = { ...env, archonVersion: '99.0.0' };
    expect((await run(newer, 'add', `${ID}@crafted-compat`)).code).toBe(0);
    const before = await snapshot(env.pluginsDir);
    const result = await run(env, 'update', `${ID}@crafted-compat`);
    expect(result.code).toBe(1);
    expect(result.err).toContain('requires Archon >=99.0.0; this is Archon 0.11.0');
    expect(await snapshot(env.pluginsDir)).toEqual(before);
  });

  test('an update to another tag on the installed commit keeps the live tree and rewrites the receipt', async () => {
    const env = await environment();
    expect((await run(env, 'add', ID)).code).toBe(0);
    const tree = packTreePath(env.pluginsDir, ID, commit('head'));
    const files = await snapshot(tree);
    // Replacing the live tree with the same bytes would delete it on the way out,
    // since the old and new tree are the same directory.
    const updated = await run(env, 'update', `${ID}@v2`);
    expect(updated.err).toBe('');
    expect(updated.out).toContain('-> v2 (commit');
    expect(updated.out).toContain('files unchanged');
    expect(await snapshot(tree)).toEqual(files);
    expect((await readReceipts(env.pluginsDir))[0]).toMatchObject({
      tag: 'v2',
      commit: commit('head'),
    });
  });

  // A read-only receipt directory makes publishing the receipt fail after the new tree
  // was renamed into place. Windows ignores the mode and root bypasses it, so the
  // failure cannot be staged there.
  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a failed receipt write removes the new tree and keeps the previous install',
    async () => {
      const env = await environment();
      expect((await run(env, 'add', ID)).code).toBe(0);
      const before = await snapshot(env.pluginsDir);
      const receiptDir = dirname(receiptPath(env.pluginsDir, ID));
      await chmod(receiptDir, 0o555);
      let result: Awaited<ReturnType<typeof run>>;
      try {
        result = await run(env, 'update', `${ID}@v1`);
      } finally {
        await chmod(receiptDir, 0o755);
      }
      expect(result.code).toBe(1);
      expect(await snapshot(packTreePath(env.pluginsDir, ID, commit('v1')))).toEqual({});
      expect(await snapshot(env.pluginsDir)).toEqual(before);
    }
  );

  test('copy writes to the repository root when run from a subdirectory', async () => {
    const env = await environment();
    expect((await run(env, 'add', `${ID}@v1`)).code).toBe(0);
    const project = join(env.projectDir, '..', 'repo');
    await mkdir(join(project, 'src', 'deep'), { recursive: true });
    Bun.spawnSync(['git', 'init', '-q'], { cwd: project });
    const copied = await run({ ...env, projectDir: join(project, 'src', 'deep') }, 'copy', ID);
    expect(copied.err).toBe('');
    expect(
      Object.keys(await snapshot(join(project, '.archon', 'workflows', 'review-kit')))
    ).toEqual(TREE_FILES);
    expect(await snapshot(join(project, 'src'))).toEqual({});
  });

  test('copy from a registered folder descendant inside Git writes only to that folder', async () => {
    const env = await environment();
    expect((await run(env, 'add', `${ID}@v1`)).code).toBe(0);
    const project = env.projectDir;
    const folder = join(project, 'ops');
    const descendant = join(folder, 'deep');
    await mkdir(descendant, { recursive: true });
    expect(Bun.spawnSync(['git', 'init', '-q', project]).exitCode).toBe(0);
    const result = await captureWorkflowCommand(join(project, '..', 'home'), async host => {
      await registerFolder(host.records.codebases, folder);
      expect(await pluginCommand('copy', [ID], { ...env, projectDir: descendant })).toBe(0);
    });
    expect(result.status, result.output).toBe(0);
    expect(Object.keys(await snapshot(join(folder, '.archon', 'workflows', 'review-kit')))).toEqual(
      TREE_FILES
    );
    expect(await snapshot(join(project, '.archon'))).toEqual({});
    expect(await snapshot(descendant)).toEqual({});
  });

  test.each([true, false])('copy works without registration storage (Git: %s)', async initGit => {
    const env = await environment();
    expect((await run(env, 'add', `${ID}@v1`)).code).toBe(0);
    await mkdir(env.projectDir, { recursive: true });
    if (initGit) expect(Bun.spawnSync(['git', 'init', '-q', env.projectDir]).exitCode).toBe(0);
    const home = join(env.projectDir, '..', 'unreadable-home');
    await mkdir(join(home, 'archon.db'), { recursive: true });
    // Inside Git, copy from a child directory: the destination must fall back to the Git root.
    const cwd = initGit ? join(env.projectDir, 'deep') : env.projectDir;
    await mkdir(cwd, { recursive: true });
    const copied = await captureCommand({ ARCHON_HOME: home }, async () => {
      expect(await pluginCommand('copy', [ID], { ...env, projectDir: cwd })).toBe(0);
    });
    expect(copied.status, copied.output).toBe(0);
    expect(
      Object.keys(await snapshot(join(env.projectDir, '.archon', 'workflows', 'review-kit')))
    ).toEqual(TREE_FILES);
    if (initGit) expect(await snapshot(cwd)).toEqual({});
  });

  // Workflow discovery reads the same receipts on every call, so "nothing installed"
  // must be empty on every platform. On Windows, Bun's recursive readdir reports a
  // missing directory as EINVAL rather than ENOENT.
  test('an install that never ran `archon plugin` has no plugins, on every platform', async () => {
    const env = await environment();
    expect(await readReceipts(env.pluginsDir)).toEqual([]);
    expect((await run(env, 'list')).out).toBe('No plugins installed.');
    await mkdir(join(env.pluginsDir, 'installed'), { recursive: true });
    expect(await readReceipts(env.pluginsDir)).toEqual([]);
  });

  test('copy makes a project-owned copy and refuses an existing destination', async () => {
    const env = await environment();
    expect((await run(env, 'add', `${ID}@v1`)).code).toBe(0);
    await mkdir(env.projectDir, { recursive: true });
    const copied = await run(env, 'copy', ID);
    expect(copied.err).toBe('');
    const target = join(env.projectDir, '.archon', 'workflows', 'review-kit');
    expect(Object.keys(await snapshot(target))).toEqual(TREE_FILES);

    // An existing destination is never merged into, even when no file would collide.
    const other = { ...env, projectDir: join(env.projectDir, '..', 'other') };
    const occupied = join(other.projectDir, '.archon', 'workflows', 'review-kit');
    await mkdir(occupied, { recursive: true });
    await writeFile(join(occupied, 'mine.txt'), 'mine');
    const refused = await run(other, 'copy', ID);
    expect(refused.err).toContain('already exists');
    expect(Object.keys(await snapshot(occupied))).toEqual(['mine.txt']);
  });

  test('repair and removal of unreadable receipts preserve unidentified pack trees', async () => {
    const env = await environment();
    expect((await run(env, 'add', `${ID}@v1`)).code).toBe(0);
    const oldTree = packTreePath(env.pluginsDir, ID, commit('v1'));
    const oldFiles = await snapshot(oldTree);
    await writeFile(receiptPath(env.pluginsDir, ID), '{not json');
    const updated = await run(env, 'update', `${ID}@v2`);
    expect(updated.err).toBe('');
    expect(updated.code).toBe(0);
    expect(updated.out).toContain('Replaced the unreadable receipt');
    const receipts = await readReceipts(env.pluginsDir);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ id: ID, tag: 'v2', commit: commit('head') });
    expect(await snapshot(oldTree)).toEqual(oldFiles);
    const tree = packTreePath(env.pluginsDir, ID, commit('head'));
    expect(Object.keys(await snapshot(tree))).toEqual(TREE_FILES);
    expect(await readFile(join(tree, 'review/review.yaml'), 'utf8')).toContain('# v2');
    expect((await run(env, 'list')).out).toBe(
      `${ID}  workflow-pack  v2  ${commit('head').slice(0, 12)}  archon any`
    );
    await writeFile(receiptPath(env.pluginsDir, ID), '{not json');
    const beforeRemove = await snapshot(env.pluginsDir);
    expect((await run(env, 'remove', ID)).code).toBe(0);
    delete beforeRemove[`installed/${ID}/receipt.json`];
    expect(await snapshot(env.pluginsDir)).toEqual(beforeRemove);
  });

  test('installs a pack whose entrypoint sits one group folder deep (#7302)', async () => {
    const env = await environment();
    const added = await run(env, 'add', 'owner/packs/packs/grouped@v1');
    expect(added.err).toBe('');
    expect(added.code).toBe(0);
  });

  test('refuses a second pack with the same owner and name', async () => {
    const env = await environment();
    expect((await run(env, 'add', `${ID}@v1`)).code).toBe(0);
    const before = await snapshot(env.pluginsDir);
    const clash = await run(env, 'add', 'owner/packs/packs/review-kit-fork@v1');
    expect(clash.err).toContain(`are both workflow packs named owner/review-kit`);
    expect(clash.err).toContain(ID);
    expect(await snapshot(env.pluginsDir)).toEqual(before);
  });

  test.each([
    [
      'a missing entrypoint',
      'owner/packs/packs/missing@v1',
      'entrypoint "go" names go/go.yaml, which is not in the pack',
    ],
    [
      'a folder with two YAML files',
      'owner/packs/packs/crowded@v1',
      'must contain exactly one .yaml or .yml file (found 2)',
    ],
    [
      'a declared group that is missing',
      'owner/packs/packs/gappy@v1',
      'declared in .pack/pack.yaml is not a folder of the pack',
    ],
    ['a symlink', `${ID}@crafted-symlink`, '"review/readme" is a symlink'],
    ['a submodule', `${ID}@crafted-submodule`, '"vendor" is a submodule'],
    ['an escaping path', `${ID}@crafted-escape`, 'escapes the plugin directory'],
    // Git keeps these names; Windows would read them as a path outside the pack.
    ['a backslash name', `${ID}@crafted-backslash`, 'which Windows reads as path syntax'],
    ['a drive-letter name', `${ID}@crafted-colon`, '"review/C:evil" contains \\ or :'],
    [
      'an incompatible Archon range',
      `${ID}@crafted-compat`,
      'requires Archon >=99.0.0; this is Archon 0.11.0',
    ],
    [
      'a declared skill folder without SKILL.md',
      `${ID}@crafted-skill-missing`,
      'skill "review-kit" names skill, which has no SKILL.md',
    ],
  ])('add and check refuse a pack with %s and write nothing', async (_case, target, message) => {
    const env = await environment();
    for (const subcommand of ['add', 'check']) {
      const { code, out, err } = await run(env, subcommand, target);
      expect(code).toBe(1);
      expect(`${out}\n${err}`).toContain(message);
    }
    expect(await snapshot(env.pluginsDir)).toEqual({});
  });

  describe('from a folder', () => {
    const packManifest = (more: Record<string, unknown> = {}): string =>
      JSON.stringify({
        ...JSON.parse(manifest('review-kit', { review: 'review/review.yaml' })),
        owner: 'owner',
        ...more,
      });

    /** A sound pack folder at `<repo>/<path>`, with extra files, in a repository unless told otherwise. */
    async function packFolder(
      files: Record<string, string> = {},
      { path = '.', inGit = true }: { path?: string; inGit?: boolean } = {}
    ): Promise<{ folder: string; inRepo: (...args: string[]) => string }> {
      const top = tempRoot(await mkdtemp(join(tmpdir(), 'plugin-pack-folder-')));
      const inRepo = (...args: string[]): string => {
        const result = Bun.spawnSync(['git', ...args], { cwd: top });
        if (result.exitCode !== 0) throw new Error(result.stderr.toString());
        return result.stdout.toString();
      };
      if (inGit) inRepo('init', '-q');
      const folder = join(top, path);
      const all = {
        'archon-plugin.json': packManifest(),
        'review/review.yaml': 'name: review\n',
        ...files,
      };
      for (const [name, content] of Object.entries(all)) {
        await mkdir(dirname(join(folder, name)), { recursive: true });
        await writeFile(join(folder, name), content);
      }
      return { folder, inRepo };
    }
    /** What `check` says of a folder, once `add` was seen to agree. */
    async function checkFolder(folder: string): Promise<{ code: number; err: string }> {
      const env = await environment();
      const { code, out, err } = await run(env, 'check', folder);
      const added = await run(env, 'add', folder);
      expect(added.code).toBe(code);
      if (code !== 0) {
        // Its own refusals are findings in the output; the tree's are errors, as `add` prints them.
        const reason = (text: string): string => text.replaceAll(/\S*repo\.git/g, '<staging>');
        if (err) expect(reason(added.err)).toBe(reason(err));
        expect(await snapshot(env.pluginsDir)).toEqual({});
      }
      return { code, err: `${out}\n${err}\n${added.err}` };
    }

    test.skipIf(process.platform === 'win32').each([
      [
        'a symlink',
        (folder: string) => symlink('review/review.yaml', join(folder, 'link.yaml')),
        '"link.yaml" is a symlink',
      ],
      [
        'a drive-letter name',
        (folder: string) => writeFile(join(folder, 'C:evil'), 'x'),
        '"C:evil" contains \\ or :',
      ],
      [
        'a nested repository',
        async (folder: string) => {
          const nested = join(folder, 'vendor');
          await createPluginRepo(nested);
          await writeFile(join(nested, 'file'), 'x');
          for (const args of [
            ['add', '.'],
            ['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-qm', 'x'],
          ])
            Bun.spawnSync(['git', ...args], { cwd: nested });
        },
        '"vendor" is a submodule',
      ],
    ])('refuses %s, as the published pack is', async (_case, add, message) => {
      const { folder } = await packFolder();
      await add(folder);
      const { code, err } = await checkFolder(folder);
      expect(code).toBe(1);
      expect(err).toContain(message);
    });

    test('compares names exactly, also on a disk that ignores case', async () => {
      const { folder } = await packFolder({
        'archon-plugin.json': packManifest({ document: 'readme.md' }),
        'README.md': 'docs\n',
      });
      const { code, err } = await checkFolder(folder);
      expect(code).toBe(1);
      expect(err).toContain('document names readme.md, which is not in the pack');
    });

    test('reads what a commit would hold, and changes nothing in the repository', async () => {
      const { folder, inRepo } = await packFolder(
        { 'node_modules/dep/index.js': 'x', 'review/built.js': 'x' },
        { path: 'packs/kit' }
      );
      await writeFile(join(folder, '..', '..', '.gitignore'), 'node_modules\nbuilt.js\n');
      // Ignored, so a bad name in it does not matter.
      if (process.platform !== 'win32') await writeFile(join(folder, 'node_modules', 'a:b'), 'x');
      const before = [inRepo('status', '--porcelain'), inRepo('count-objects', '-v')];
      const sound = await checkFolder(folder);
      expect(sound.code).toBe(0);
      expect([inRepo('status', '--porcelain'), inRepo('count-objects', '-v')]).toEqual(before);
      // An entrypoint that is ignored is missing from the published pack.
      await writeFile(join(folder, '..', '..', '.gitignore'), 'node_modules\nreview.yaml\n');
      expect((await checkFolder(folder)).err).toContain('which is not in the pack');
      // One that is tracked anyway is not.
      inRepo('add', '--force', 'packs/kit/review/review.yaml');
      expect((await checkFolder(folder)).code).toBe(0);
    });

    test('run from a commit hook, leaves the index being committed alone', async () => {
      const { folder, inRepo } = await packFolder();
      inRepo('add', '.');
      await writeFile(join(folder, 'untracked.md'), 'x');
      const before = inRepo('ls-files', '--stage');
      const inherited = process.env.GIT_INDEX_FILE;
      process.env.GIT_INDEX_FILE = join(folder, '.git', 'index');
      try {
        expect((await checkFolder(folder)).code).toBe(0);
      } finally {
        if (inherited === undefined) delete process.env.GIT_INDEX_FILE;
        else process.env.GIT_INDEX_FILE = inherited;
      }
      expect(inRepo('ls-files', '--stage')).toBe(before);
    });

    test('refuses a submodule that is not checked out', async () => {
      const { folder, inRepo } = await packFolder();
      inRepo('update-index', '--add', '--cacheinfo', `160000,${commit('v1')},vendor`);
      await mkdir(join(folder, 'vendor'));
      const { code, err } = await checkFolder(folder);
      expect(code).toBe(1);
      expect(err).toContain('"vendor" is a submodule');
    });

    test('a pack folder that is ignored as a whole is not sound, and a deleted file is not in it', async () => {
      const { folder, inRepo } = await packFolder({ 'notes.md': 'x' }, { path: 'kit' });
      inRepo('add', '.');
      await rm(join(folder, 'notes.md'));
      expect((await checkFolder(folder)).code).toBe(0);
      await rm(join(folder, 'review', 'review.yaml'));
      expect((await checkFolder(folder)).err).toContain('which is not in the pack');
      const ignored = await packFolder({}, { path: 'kit' });
      await writeFile(join(ignored.folder, '..', '.gitignore'), 'kit\n');
      expect((await checkFolder(ignored.folder)).code).toBe(1);
    });

    // Root reads every folder, and Windows has no such mode.
    test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'a tracked folder that cannot be read is an error',
      async () => {
        const { folder, inRepo } = await packFolder({ 'docs/a.md': 'x' });
        inRepo('add', '.');
        await chmod(join(folder, 'docs'), 0);
        try {
          expect((await checkFolder(folder)).code).toBe(1);
        } finally {
          await chmod(join(folder, 'docs'), 0o755);
        }
      }
    );

    test('a repository Git cannot read is an error, not a folder outside Git', async () => {
      const { folder } = await packFolder({}, { path: 'kit' });
      await writeFile(join(folder, '..', '.git', 'config'), '[broken');
      const { code, err } = await checkFolder(folder);
      expect(code).toBe(1);
      expect(err).toContain('config');
    });

    test('checks a folder outside Git', async () => {
      const { folder } = await packFolder({}, { inGit: false });
      expect((await checkFolder(folder)).code).toBe(0);
      await writeFile(join(folder, 'review', 'second.yaml'), 'name: second\n');
      expect((await checkFolder(folder)).err).toContain('must contain exactly one');
    });

    const forge = { kind: 'forge', executable: 'archon-forge-x' };
    test.each([
      ['a pack without an owner', { owner: undefined }, 'Add "owner"'],
      ['a forge plugin', forge, 'Only a workflow pack installs from a folder. A forge plugin'],
      ['a provider plugin', { kind: 'provider', executable: 'archon-provider-x' }, 'A provider'],
      ['a chat plugin', { kind: 'chat', executable: 'archon-chat-x' }, 'A chat plugin'],
      ['an older Archon', { compatibility: { archon: '>=99.0.0' } }, 'requires Archon >=99.0.0'],
      ['no SKILL.md', { skill: { name: 'kit', path: 'skill' } }, 'has no SKILL.md'],
      ['a missing entrypoint', { entrypoints: { go: 'go/go.yaml' } }, 'which is not in the pack'],
    ])('check and add refuse %s', async (_case, more, reason) => {
      const { folder } = await packFolder({ 'archon-plugin.json': packManifest(more) });
      const { code, err } = await checkFolder(folder);
      expect(code).toBe(1);
      // Once from each command.
      expect(err.split(reason)).toHaveLength(3);
    });

    test('check and add take the same targets as folders', async () => {
      const { folder } = await packFolder({}, { path: 'owner/kit' });
      const projectDir = join(folder, '..', '..');
      for (const target of ['owner/kit', './owner/kit', folder]) {
        const env = { ...(await environment()), projectDir };
        expect((await run(env, 'check', target)).out).toContain(folder);
        expect((await run(env, 'add', target)).out).toContain(folder);
      }
      const env = { ...(await environment()), projectDir };
      for (const subcommand of ['check', 'add']) {
        expect((await run(env, subcommand, './gone')).err).toContain(
          `no folder at ${join(projectDir, 'gone')}`
        );
        expect((await run(env, subcommand, 'owner/gone')).err).toContain('/owner/gone.git');
      }
    });

    const FOLDER_ID = 'owner/review-kit';
    /** GitHub cannot be reached: whatever works here does not ask it. */
    const offline = async (): Promise<PluginCommandEnvironment> => ({
      ...(await environment()),
      githubUrl: 'file:///nowhere',
      rawUrl: 'http://127.0.0.1:1',
    });
    const installedTree = async (env: PluginCommandEnvironment): Promise<string> => {
      const [receipt] = await readReceipts(env.pluginsDir);
      if (!receipt || !isPackReceipt(receipt)) throw new Error('no pack is installed');
      return packTreePath(env.pluginsDir, receipt.id, packRevision(receipt));
    };
    const updateState = async (env: PluginCommandEnvironment): Promise<unknown> =>
      (await listed(env, { updates: true })).plugins[0]?.update;

    test.each([
      ['a repository', { path: '.', inGit: true }],
      ['a subfolder of a repository', { path: 'packs/kit', inGit: true }],
      ['a folder outside Git', { path: '.', inGit: false }],
    ])('add, list, update and remove a pack from %s', async (_case, where) => {
      const env = await offline();
      const { folder } = await packFolder(
        { '.gitignore': 'secret.txt\n', 'secret.txt': 'x', 'uncommitted.md': 'x' },
        where
      );
      const added = await run(env, 'add', folder);
      expect(added.err).toBe('');
      expect(added.out).toContain('owner/review-kit:review');
      const [receipt] = await readReceipts(env.pluginsDir);
      expect(receipt).toMatchObject({
        id: FOLDER_ID,
        folder: { path: folder, digest: expect.stringMatching(/^[0-9a-f]{40}$/) },
      });
      expect(receipt).not.toHaveProperty('commit');
      expect(receipt).not.toHaveProperty('tag');
      const tree = await installedTree(env);
      const files = await snapshot(tree);
      expect(Object.keys(files)).toEqual([
        '.gitignore',
        'archon-plugin.json',
        'review/review.yaml',
        'uncommitted.md',
      ]);
      expect((await run(env, 'list')).out).toContain(folder);
      expect(await updateState(env)).toEqual({ state: 'current' });

      await writeFile(join(folder, 'review', 'review.yaml'), 'name: review\n# edited\n');
      expect(await snapshot(tree)).toEqual(files);
      expect(await updateState(env)).toEqual({ state: 'available', folder });
      expect((await run(env, 'update', `${FOLDER_ID}@v1`)).err).toContain('has no tags');
      expect((await run(env, 'update', FOLDER_ID)).err).toBe('');
      const updated = await installedTree(env);
      expect(await readFile(join(updated, 'review', 'review.yaml'), 'utf8')).toContain('# edited');
      expect(await snapshot(tree)).toEqual({});

      const before = await snapshot(env.pluginsDir);
      expect((await run(env, 'update', FOLDER_ID)).out).toContain('is current');
      expect(await snapshot(env.pluginsDir)).toEqual(before);

      expect((await run(env, 'remove', FOLDER_ID)).code).toBe(0);
      expect(await snapshot(env.pluginsDir)).toEqual({});
    });

    test.skipIf(process.platform === 'win32')('an executable bit alone is an update', async () => {
      const env = await offline();
      const { folder } = await packFolder();
      await run(env, 'add', folder);
      await chmod(join(folder, 'review', 'review.yaml'), 0o755);
      expect(await updateState(env)).toEqual({ state: 'available', folder });
    });

    test('a folder that moved away or holds another pack blocks the update, not the pack', async () => {
      const env = await offline();
      const { folder } = await packFolder({}, { path: 'kit' });
      await run(env, 'add', folder);
      const before = await snapshot(env.pluginsDir);
      await writeFile(join(folder, 'archon-plugin.json'), packManifest({ name: 'other' }));
      expect((await run(env, 'update', FOLDER_ID)).err).toContain('now holds owner/other');
      expect(await updateState(env)).toMatchObject({ state: 'blocked', folder });

      await rename(folder, `${folder}-moved`);
      const updated = await run(env, 'update', FOLDER_ID);
      expect(updated.code).toBe(1);
      expect(updated.err).toContain(`The folder ${folder} is no longer there`);
      expect(await updateState(env)).toMatchObject({ state: 'blocked', folder });
      expect(await snapshot(env.pluginsDir)).toEqual(before);

      const live = { kind: 'receipts', pluginsDir: env.pluginsDir } as const;
      expect((await listInstalledPacks(live)).packs).toHaveLength(1);
      expect((await run(env, 'remove', FOLDER_ID)).code).toBe(0);
      expect(await snapshot(env.pluginsDir)).toEqual({});
    });

    test('workflows and rules have the names of the published pack', async () => {
      const { folder } = await packFolder();
      const names = async (target: string): Promise<unknown> => {
        const { pluginsDir, ...env } = await environment();
        expect((await run({ ...env, pluginsDir }, 'add', target)).err).toBe('');
        const { packs } = await listInstalledPacks({ kind: 'receipts', pluginsDir });
        // The key names the pack's rules, settings and bindings.
        return packs.map(pack => [
          pack.key,
          Object.keys(pack.manifest.entrypoints).map(name => installedWorkflowName(pack, name)),
        ]);
      };
      expect(await names(folder)).toEqual(await names(ID));
    });

    test('a pack never silently replaces another of the same identity', async () => {
      const { folder } = await packFolder();
      const shouting = await packFolder({ 'archon-plugin.json': packManifest({ owner: 'Owner' }) });
      const refuse = async (env: PluginCommandEnvironment, targets: string[]): Promise<void> => {
        const before = await snapshot(env.pluginsDir);
        for (const target of targets) {
          const { code, err } = await run(env, 'add', target);
          expect(code).toBe(1);
          expect(err).toContain('archon plugin remove');
        }
        expect(await snapshot(env.pluginsDir)).toEqual(before);
      };
      const github = await environment();
      expect((await run(github, 'add', ID)).code).toBe(0);
      await refuse(github, [folder, shouting.folder]);

      const local = await environment();
      expect((await run(local, 'add', folder)).code).toBe(0);
      const copy = await packFolder();
      await refuse(local, [ID, FOLDER_ID, copy.folder, shouting.folder]);
      expect((await run(local, 'add', folder)).err).toContain(`archon plugin update ${FOLDER_ID}`);

      // One receipt file on a disk that ignores case, whatever the other plugin is.
      const other = await environment();
      const id = 'OWNER/review-kit';
      await mkdir(dirname(receiptPath(other.pluginsDir, id)), { recursive: true });
      await writeFile(
        receiptPath(other.pluginsDir, id),
        JSON.stringify({
          schemaVersion: 1,
          id,
          manifest: { schemaVersion: 1, name: 'x', description: 'x', ...forge },
          tag: 'v1',
          commit: commit('v1'),
          installedAt: new Date().toISOString(),
          files: [{ path: 'archon-forge-x', sha256: 'b'.repeat(64) }],
        })
      );
      await refuse(other, [folder]);
    });

    test('packs whose owners differ only in case all work, from a folder and from GitHub', async () => {
      const env = await environment();
      const folderOf = async (owner: string, name: string): Promise<string> =>
        (await packFolder({ 'archon-plugin.json': packManifest({ owner, name }) })).folder;
      const add = async (target: string): Promise<void> => {
        const { code, err } = await run(env, 'add', target);
        expect(code, err).toBe(0);
      };
      const usable = async (): Promise<string[]> => {
        const { packs, errors } = await listInstalledPacks({
          kind: 'receipts',
          pluginsDir: env.pluginsDir,
        });
        expect(errors).toEqual([]);
        return packs.map(pack => installedWorkflowName(pack, 'review')).sort();
      };

      const second = await folderOf('acme', 'b');
      await add(await folderOf('Acme', 'a'));
      await add(second);
      expect(await usable()).toEqual(['Acme/a:review', 'acme/b:review']);
      expect((await run(env, 'list')).out).not.toContain('unreadable');

      await writeFile(join(second, 'new.md'), 'x');
      expect((await run(env, 'update', 'acme/b')).out).toContain('Updated acme/b');

      // The unrelated owner's pack goes in, and then GitHub's `owner` beside it.
      await add(await folderOf('Owner', 'c'));
      await add(ID);
      expect(await usable()).toEqual([
        'Acme/a:review',
        'Owner/c:review',
        'acme/b:review',
        'owner/review-kit:review',
      ]);

      // Removing both leaves a folder spelled `Acme` that the next `acme` install lands in.
      expect((await run(env, 'remove', 'Acme/a')).code).toBe(0);
      expect((await run(env, 'remove', 'acme/b')).code).toBe(0);
      await add(second);
      expect(await usable()).toContain('acme/b:review');
    });

    test('nothing about a pack from a folder goes to telemetry', async () => {
      const capture = spyOn(telemetry, 'capturePluginInstalled').mockImplementation(
        () => undefined
      );
      try {
        // With the fixture's URLs no install is reported, whatever it came from.
        const env = { ...(await environment()), githubUrl: undefined, rawUrl: undefined };
        const { folder } = await packFolder();
        expect((await run(env, 'add', folder)).code).toBe(0);
        await writeFile(join(folder, 'new.md'), 'x');
        expect((await run(env, 'update', FOLDER_ID)).out).toContain('Updated');
        expect(capture).not.toHaveBeenCalled();
        reportInstalled(
          { pluginId: ID, kind: 'workflow-pack', action: 'add', readAnonymously: true },
          env
        );
        expect(capture).toHaveBeenCalledTimes(1);
      } finally {
        capture.mockRestore();
      }
    });
  });

  test('check accepts a pack that installs, names its commit and installs nothing', async () => {
    const env = await environment();
    const { code, out } = await run(env, 'check', `${ID}@v1`);
    expect(code).toBe(0);
    expect(out).toContain(`v1 (commit ${commit('v1')})`);
    expect(await snapshot(env.pluginsDir)).toEqual({});
  });

  test('names the skill a pack ships and the command that adds it, writing nothing into a project', async () => {
    const env = await environment();
    const result = await run(env, 'add', `${ID}@crafted-skill`);
    expect(result.err).toBe('');
    expect(result.out).toContain(
      `  Ships the agent skill review-kit. Add it to a project: archon skill add --pack ${ID}`
    );
    expect(await snapshot(env.projectDir)).toEqual({});
  });

  // Windows runners and many Windows users set core.autocrlf=true globally. The
  // installed tree must hold the committed bytes regardless.
  test("installs the committed bytes even when the pack's own .gitattributes asks otherwise", async () => {
    const env = await environment();
    const result = await run(env, 'add', `${ID}@crafted-attributes`);
    expect(result.err).toBe('');
    const tree = packTreePath(env.pluginsDir, ID, commit('crafted-attributes'));
    expect(await readFile(join(tree, 'review/review.yaml'), 'utf8')).toBe('name: review\n# $Id$\n');
    expect(await readFile(join(tree, '.gitattributes'), 'utf8')).toBe('* text eol=crlf ident\n');
  });

  test("installs the committed bytes even when the user's git converts line endings", async () => {
    const env = await environment();
    const saved = { ...process.env };
    Object.assign(process.env, {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.autocrlf',
      GIT_CONFIG_VALUE_0: 'true',
    });
    try {
      expect((await run(env, 'add', `${ID}@v1`)).code).toBe(0);
    } finally {
      for (const key of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0']) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
    const installed = await readFile(
      join(packTreePath(env.pluginsDir, ID, commit('v1')), 'review/review.yaml'),
      'utf8'
    );
    expect(installed).toBe('name: review\n# v1\n');
  });

  test('a file outside the plugin never blocks the install, whatever its name', async () => {
    const env = await environment();
    const result = await run(env, 'add', `${ID}@crafted-outside`);
    expect(result.err).toBe('');
    expect(result.code).toBe(0);
    expect(
      Object.keys(await snapshot(packTreePath(env.pluginsDir, ID, commit('crafted-outside'))))
    ).toEqual(['archon-plugin.json', 'review/review.yaml']);
  });
});
