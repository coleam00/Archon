import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { removeTempTree, trackTempRoots } from '@archon/paths/test-utils';
import { prepareWorkflowSource, preparedWorkflowSourceRecord } from '@archon/workflows/run-source';
import { loadRepoConfig } from '../config/config-loader';
import { BaseChangedRefusedError, definitionsStartCommit } from './binding-definitions';
import { discoverBindingWorkflows } from './checked-binding-workflows';
import {
  DefinitionSourceError,
  withOneDefinitionsRead,
  withBasePackSettings,
  withLayeredDefinitions,
} from './definition-source';
import { getTriggersPath } from './trigger-files';
import type { FrozenPackSettings } from '@archon/workflows/workflow-source';

const track = trackTempRoots();

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(['git', '-C', cwd, ...args]);
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function commitAll(repo: string, message: string): void {
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', message);
}

/**
 * A remote with `dev`, an operator checkout cloned from it, and a second clone that lands
 * changes on the remote the operator has not pulled. Built once with Git; each test gets a
 * copy whose clones point at its own remote.
 */
function buildProject(root: string): void {
  const remote = join(root, 'remote.git');
  Bun.spawnSync(['git', 'init', '-q', '--bare', '--initial-branch=dev', remote]);
  const clone = (name: string): string => {
    const path = join(root, name);
    Bun.spawnSync(['git', 'clone', '-q', remote, path]);
    git(path, 'config', 'user.name', 'Test');
    git(path, 'config', 'user.email', 'test@example.com');
    return path;
  };
  const upstream = clone('upstream');
  write(upstream, '.archon/workflows/build.yaml', 'name: build\nversion: old\n');
  write(upstream, '.archon/commands/plan.md', 'old plan\n');
  write(upstream, '.archon/scripts/check.ts', 'old check\n');
  write(upstream, '.archon/workflows/pack/.pack/pack.yaml', 'settings: {depth: 1}\n');
  write(
    upstream,
    '.archon/config.yaml',
    'aliases: {"@fast": {provider: claude, model: old-model}}\n'
  );
  write(upstream, '.gitignore', '.archon/workflows/scratch/\n');
  write(upstream, 'src/app.ts', 'app\n');
  commitAll(upstream, 'initial');
  git(upstream, 'push', '-q', 'origin', 'dev');
  clone('checkout');
}

let template: string | undefined;
afterAll(async () => {
  if (template) await removeTempTree(template);
});

function project(): { checkout: string; upstream: string } {
  if (template === undefined) {
    template = realpathSync(mkdtempSync(join(tmpdir(), 'archon-definitions-template-')));
    buildProject(template);
  }
  const root = track(realpathSync(mkdtempSync(join(tmpdir(), 'archon-definitions-'))));
  cpSync(template, root, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  // Point each copied clone at the copied remote. Git writes the URL into its config in its
  // own spelling (on Windows, with escaped backslashes), so set it through Git rather than
  // editing the file.
  for (const clone of ['upstream', 'checkout']) {
    git(join(root, clone), 'remote', 'set-url', 'origin', join(root, 'remote.git'));
  }
  return { checkout: join(root, 'checkout'), upstream: join(root, 'upstream') };
}

function land(upstream: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) write(upstream, path, content);
  commitAll(upstream, 'land');
  git(upstream, 'push', '-q', 'origin', 'dev');
}

/** Everything about a checkout a run must leave as it was. */
function snapshot(checkout: string): string {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else files.push(`${path}:${createHash('sha256').update(readFileSync(path)).digest('hex')}`);
    }
  };
  walk(checkout);
  const index = createHash('sha256')
    .update(readFileSync(join(checkout, '.git', 'index')))
    .digest('hex');
  return JSON.stringify({
    head: git(checkout, 'rev-parse', 'HEAD'),
    branches: git(checkout, 'for-each-ref', 'refs/heads'),
    // No optional locks: a plain status would rewrite the index this compares.
    status: git(checkout, '--no-optional-locks', 'status', '--porcelain', '--ignored'),
    index,
    files: files.sort(),
    indexMtime: statSync(join(checkout, '.git', 'index')).mtimeMs,
  });
}

/** The composed files, read while the composition exists. */
const compose = (checkout: string) =>
  withLayeredDefinitions({ checkout }, async composed => {
    const files = new Map<string, string>();
    const walk = (dir: string, rel: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = rel === '' ? entry.name : `${rel}/${entry.name}`;
        if (entry.isDirectory()) walk(join(dir, entry.name), path);
        else files.set(path, readFileSync(join(dir, entry.name), 'utf8'));
      }
    };
    walk(composed.root, '');
    return {
      definitions: composed.definitions,
      read: (path: string): string | undefined => files.get(path),
      hasApp: files.has('src/app.ts'),
    };
  });

const refusal = async (checkout: string): Promise<DefinitionSourceError> => {
  const error = await compose(checkout).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(DefinitionSourceError);
  return error as DefinitionSourceError;
};

describe("a run's definitions", () => {
  test('come from the base branch the checkout has not pulled', async () => {
    const { checkout, upstream } = project();
    land(upstream, {
      '.archon/workflows/build.yaml': 'name: build\nversion: new\n',
      '.archon/commands/plan.md': 'new plan\n',
      '.archon/scripts/check.ts': 'new check\n',
      '.archon/workflows/pack/.pack/pack.yaml': 'settings: {depth: 2}\n',
      '.archon/config.yaml': 'aliases: {"@fast": {provider: claude, model: new-model}}\n',
      'src/app.ts': 'new app\n',
    });
    const before = snapshot(checkout);

    const { definitions, read, hasApp } = await compose(checkout);

    expect(read('.archon/workflows/build.yaml')).toContain('version: new');
    expect(read('.archon/commands/plan.md')).toBe('new plan\n');
    expect(read('.archon/scripts/check.ts')).toBe('new check\n');
    expect(read('.archon/workflows/pack/.pack/pack.yaml')).toContain('depth: 2');
    expect(read('.archon/config.yaml')).toContain('new-model');
    // Only definitions are composed; the code comes from the run's own checkout.
    expect(hasApp).toBe(false);
    expect(definitions).toMatchObject({
      from: 'base',
      remote: 'origin',
      branch: 'dev',
      commit: git(upstream, 'rev-parse', 'HEAD'),
      checkout,
      local_files: [],
    });
    expect(snapshot(checkout)).toBe(before);
  });

  test("carry the checkout's uncommitted, untracked and ignored changes, each listed", async () => {
    const { checkout, upstream } = project();
    land(upstream, { 'src/app.ts': 'new app\n' });
    write(
      checkout,
      '.archon/config.yaml',
      'aliases: {"@fast": {provider: claude, model: local-model}}\n'
    );
    write(checkout, '.archon/workflows/trial.yaml', 'name: trial\n');
    write(checkout, '.archon/workflows/scratch/notes.md', 'ignored\n');
    rmSync(join(checkout, '.archon/commands/plan.md'));
    write(checkout, 'src/app.ts', 'local code edit\n');
    const before = snapshot(checkout);

    const { definitions, read } = await compose(checkout);

    expect(read('.archon/config.yaml')).toContain('local-model');
    expect(read('.archon/workflows/trial.yaml')).toBe('name: trial\n');
    expect(read('.archon/workflows/scratch/notes.md')).toBe('ignored\n');
    expect(read('.archon/commands/plan.md')).toBeUndefined();
    expect(definitions.local_files).toEqual([
      { path: '.archon/commands/plan.md', change: 'deleted' },
      { path: '.archon/config.yaml', change: 'modified' },
      { path: '.archon/workflows/scratch/notes.md', change: 'ignored' },
      { path: '.archon/workflows/trial.yaml', change: 'added' },
    ]);
    expect(snapshot(checkout)).toBe(before);
  });

  test('from a checkout below the repository root come from that directory of the base', async () => {
    const { checkout, upstream } = project();
    land(upstream, { 'pkg/.archon/workflows/build.yaml': 'name: build\nversion: pkg\n' });
    write(checkout, 'pkg/.archon/workflows/trial.yaml', 'name: trial\n');

    const { definitions, read } = await compose(join(checkout, 'pkg'));

    expect(read('.archon/workflows/build.yaml')).toBe('name: build\nversion: pkg\n');
    expect(read('.archon/workflows/trial.yaml')).toBe('name: trial\n');
    expect(definitions.local_files).toEqual([
      { path: '.archon/workflows/trial.yaml', change: 'added' },
    ]);
  });

  test('refuse a file changed both in the checkout and on the base, naming both sides', async () => {
    const { checkout, upstream } = project();
    land(upstream, {
      '.archon/config.yaml': 'aliases: {"@fast": {provider: claude, model: new-model}}\n',
    });
    write(
      checkout,
      '.archon/config.yaml',
      'aliases: {"@fast": {provider: claude, model: local-model}}\n'
    );

    const error = await refusal(checkout);

    expect(error.message).toContain('.archon/config.yaml: uncommitted in');
    expect(error.message).toContain(checkout);
    expect(error.message).toContain('changed on origin/dev between');
  });

  test("carry the project's pack settings, uncommitted, untracked and ignored ones included", async () => {
    const { checkout, upstream } = project();
    land(upstream, {
      '.gitignore': '.archon/workflows/scratch/\n.archon/packs/private.yaml\n',
      '.archon/packs/kit.yaml': 'settings: {tone: old}\n',
    });
    git(checkout, 'pull', '-q', '--ff-only');
    write(checkout, '.archon/packs/kit.yaml', 'settings: {tone: trial}\n');
    write(checkout, '.archon/packs/new.yaml', 'settings: {}\n');
    write(checkout, '.archon/packs/private.yaml', 'settings: {key: x}\n');
    write(checkout, '.archon/workflows/trial.yaml', 'name: trial\n');
    const local_files = [
      { path: '.archon/packs/kit.yaml', change: 'modified' as const },
      { path: '.archon/packs/new.yaml', change: 'added' as const },
      { path: '.archon/packs/private.yaml', change: 'ignored' as const },
    ];
    const settings = ({ root, record }: FrozenPackSettings) => ({
      tone: readFileSync(join(root, '.archon/packs/kit.yaml'), 'utf8'),
      record,
    });

    const { read, definitions } = await compose(checkout);
    expect(read('.archon/packs/kit.yaml')).toContain('trial');
    expect(definitions.local_files).toEqual([
      ...local_files,
      { path: '.archon/workflows/trial.yaml', change: 'added' },
    ]);
    const expected = {
      tone: 'settings: {tone: trial}\n',
      record: {
        remote: 'origin',
        branch: 'dev',
        commit: git(upstream, 'rev-parse', 'HEAD'),
        checkout,
        local_files,
      },
    };
    expect(
      await withLayeredDefinitions({ checkout }, async composed => settings(composed.packSettings))
    ).toEqual(expected);
    expect(await withBasePackSettings({ checkout }, async frozen => settings(frozen))).toEqual(
      expected
    );
  });

  test('refuse settings changed on both sides, for an explicit source too, but not that source for a workflow conflict', async () => {
    const { checkout, upstream } = project();
    land(upstream, { '.archon/workflows/build.yaml': 'name: build\nversion: new\n' });
    write(checkout, '.archon/workflows/build.yaml', 'name: build\nversion: mine\n');
    expect((await refusal(checkout)).message).toContain('workflow try --source');
    const settingsOnly = () => withBasePackSettings({ checkout }, async () => 'composed');
    expect(await settingsOnly()).toBe('composed');

    land(upstream, { '.archon/packs/kit.yaml': 'settings: {tone: theirs}\n' });
    write(checkout, '.archon/packs/kit.yaml', 'settings: {tone: mine}\n');
    const refused = (await settingsOnly().catch((error: unknown) => error)) as Error;
    expect(refused).toBeInstanceOf(DefinitionSourceError);
    expect(refused.message).toContain('.archon/packs/kit.yaml: uncommitted in');
    // Naming a source is no way out: its settings come from here too.
    expect(refused.message).not.toContain('--source');
  });

  test('take an uncommitted repair of an invalid committed config, and refuse one still invalid', async () => {
    const { checkout, upstream } = project();
    land(upstream, { '.archon/config.yaml': 'env: []\n' });
    expect((await refusal(checkout)).message).toContain(
      '.archon/config.yaml, the copy on origin/dev, is invalid'
    );

    git(checkout, 'pull', '-q', '--ff-only');
    write(checkout, '.archon/config.yaml', 'env: {}\n');
    expect((await compose(checkout)).read('.archon/config.yaml')).toBe('env: {}\n');

    write(checkout, '.archon/config.yaml', 'env: [still-a-list]\n');
    expect((await refusal(checkout)).message).toContain('Invalid env config');
  });

  test('refuse a config that is not valid YAML, naming the copy, rather than read it as no command folder', async () => {
    const { checkout, upstream } = project();
    land(upstream, { '.archon/config.yaml': 'commands: [\n' });
    expect((await refusal(checkout)).message).toMatch(
      /\.archon\/config\.yaml, the copy on origin\/dev, is invalid.*not valid YAML/
    );
    write(checkout, '.archon/config.yaml', 'commands: [\n');
    const local = (await refusal(checkout)).message;
    expect(local).toContain(join(checkout, '.archon', 'config.yaml'));
    expect(local).toContain('not valid YAML');
  });

  test('refuse a config path that cannot be read, rather than read it as no command folder', async () => {
    const { checkout, upstream } = project();
    rmSync(join(checkout, '.archon', 'config.yaml'));
    mkdirSync(join(checkout, '.archon', 'config.yaml'));
    // The project's own copy is valid, so only the checkout's command-folder read meets the
    // directory.
    const error = await withLayeredDefinitions(
      { checkout, repoPath: upstream },
      async () => {}
    ).catch((caught: unknown) => caught);
    expect((error as NodeJS.ErrnoException).code).toBe('EISDIR');
  });

  test("read the commands of an uncommitted repair's folder over a base config that is not valid YAML", async () => {
    const { checkout, upstream } = project();
    land(upstream, {
      '.archon/config.yaml': 'commands: [\n',
      'custom/fix.md': 'fix command\n',
    });
    git(checkout, 'pull', '-q', '--ff-only');
    write(checkout, '.archon/config.yaml', 'commands:\n  folder: custom\n');
    expect((await compose(checkout)).read('custom/fix.md')).toBe('fix command\n');
  });

  test('take a local change the base made identically', async () => {
    const { checkout, upstream } = project();
    land(upstream, {
      '.archon/config.yaml': 'aliases: {"@fast": {provider: claude, model: new-model}}\n',
    });
    write(
      checkout,
      '.archon/config.yaml',
      'aliases: {"@fast": {provider: claude, model: new-model}}\n'
    );

    const { read } = await compose(checkout);

    expect(read('.archon/config.yaml')).toContain('new-model');
  });

  test("read the base, not the checkout's branch, for a file committed there and not changed locally", async () => {
    const { checkout, upstream } = project();
    git(checkout, 'switch', '-qc', 'feature');
    write(checkout, '.archon/workflows/build.yaml', 'name: build\nversion: feature\n');
    commitAll(checkout, 'feature workflow');
    land(upstream, { '.archon/workflows/build.yaml': 'name: build\nversion: landed\n' });

    const { read, definitions } = await compose(checkout);

    expect(read('.archon/workflows/build.yaml')).toContain('version: landed');
    expect(definitions.local_files).toEqual([]);
  });

  test('take separate local and landed files in one new directory', async () => {
    const { checkout, upstream } = project();
    land(upstream, { '.archon/workflows/new/base.yaml': 'name: base\n' });
    write(checkout, '.archon/workflows/new/local.yaml', 'name: local\n');

    const { read, definitions } = await compose(checkout);

    expect(read('.archon/workflows/new/base.yaml')).toBe('name: base\n');
    expect(read('.archon/workflows/new/local.yaml')).toBe('name: local\n');
    expect(definitions.local_files).toEqual([
      { path: '.archon/workflows/new/local.yaml', change: 'added' },
    ]);
  });

  test('keep committed definitions an archive would leave out, and follow links within the repository', async () => {
    const { checkout, upstream } = project();
    write(upstream, 'shared/build.yaml', 'name: shared\n');
    write(upstream, 'shared/steps/one.md', 'step one\n');
    symlinkSync('../../shared/build.yaml', join(upstream, '.archon/workflows/linked.yaml'));
    symlinkSync('../../shared/steps', join(upstream, '.archon/commands/steps'));
    write(upstream, '.gitattributes', '.archon export-ignore\n');
    commitAll(upstream, 'linked');
    git(upstream, 'push', '-q', 'origin', 'dev');

    const { read } = await compose(checkout);

    expect(read('.archon/workflows/build.yaml')).toContain('version: old');
    expect(read('.archon/workflows/linked.yaml')).toBe('name: shared\n');
    expect(read('.archon/commands/steps/one.md')).toBe('step one\n');
  });

  test('refuse a checkout that shares no history with the base', async () => {
    const { checkout } = project();
    git(checkout, 'switch', '-q', '--orphan', 'unrelated');
    write(checkout, 'other.txt', 'x');
    commitAll(checkout, 'unrelated');

    const error = await refusal(checkout);

    expect(error.message).toContain('shares no history with origin/dev');
  });

  test("refuse with git's own error when git cannot read the merge base", async () => {
    const { checkout } = project();
    write(checkout, 'one.txt', '1');
    commitAll(checkout, 'one');
    const lost = git(checkout, 'rev-parse', 'HEAD');
    write(checkout, 'two.txt', '2');
    commitAll(checkout, 'two');
    rmSync(join(checkout, '.git', 'objects', lost.slice(0, 2), lost.slice(2)), { force: true });

    const error = await refusal(checkout);

    expect(error.message).toContain('could not be read');
    expect(error.message).toContain(lost);
    expect(error.message).not.toContain('shares no history');
  });

  test('refuse a checkout with no commit', async () => {
    const { checkout } = project();
    git(checkout, 'switch', '-q', '--orphan', 'unborn');

    const error = await refusal(checkout);

    expect(error.message).toContain('has no commit');
  });

  test('read the local branch as the base of a repository with no remote', async () => {
    const root = track(realpathSync(mkdtempSync(join(tmpdir(), 'archon-definitions-'))));
    git(root, 'init', '-q', '--initial-branch=main');
    write(root, '.archon/workflows/build.yaml', 'name: build\nversion: committed\n');
    git(root, 'add', '-A');
    git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base');
    write(root, '.archon/workflows/local.yaml', 'name: local\n');

    const { definitions, read } = await compose(root);

    expect(read('.archon/workflows/build.yaml')).toBe('name: build\nversion: committed\n');
    expect(read('.archon/workflows/local.yaml')).toBe('name: local\n');
    expect(definitions).toMatchObject({ branch: 'main', commit: git(root, 'rev-parse', 'HEAD') });
    expect(definitions.remote).toBeUndefined();
  });

  test('refuse a base that cannot be fetched, naming the ref', async () => {
    const { checkout } = project();

    const error = await withLayeredDefinitions(
      {
        checkout,
        baseOverride: 'missing',
        project: { id: 'cb-1', name: 'acme/widget' },
      },
      async () => undefined
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(DefinitionSourceError);
    expect((error as Error).message).toContain('origin/missing');
    // The start named this base, so the fix is the start's, never the project's.
    expect((error as Error).message).not.toContain('archon project set');
  });

  test("a project's missing default branch whose remote cannot be read names no project command", async () => {
    const { checkout } = project();
    git(checkout, 'remote', 'set-url', 'origin', join(checkout, 'no-such-remote.git'));

    const error = await withLayeredDefinitions(
      {
        checkout,
        defaultBranch: 'missing',
        project: { id: 'cb-1', name: 'acme/widget' },
      },
      async () => undefined
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(DefinitionSourceError);
    expect((error as Error).message).toContain('origin/missing');
    // Nothing proved the branch is absent, so no repair is offered.
    expect((error as Error).message).not.toContain('archon project set');
  });

  test("a project's missing default branch names the project command that fixes it", async () => {
    const { checkout } = project();

    const error = await withLayeredDefinitions(
      {
        checkout,
        defaultBranch: 'missing',
        project: { id: 'cb-1', name: 'acme/widget' },
      },
      async () => undefined
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(DefinitionSourceError);
    const message = (error as Error).message;
    expect(message).toContain('origin/missing');
    expect(message).toContain('project "acme/widget"');
    // The one wording that names this fix, owned by the worktree provider.
    expect(message).toContain('change it with projectSet');
    expect(message).toContain('`archon project set --project "cb-1" --base-branch <branch>`');
    expect(message).toContain('`--clear-base-branch`');
  });

  test('carry an uncommitted edit made through a definition symlink, listed under the link', async () => {
    const { checkout, upstream } = project();
    write(upstream, 'shared/build.yaml', 'name: shared\n');
    rmSync(join(upstream, '.archon/workflows/build.yaml'));
    symlinkSync('../../shared/build.yaml', join(upstream, '.archon/workflows/build.yaml'));
    commitAll(upstream, 'linked');
    git(upstream, 'push', '-q', 'origin', 'dev');
    git(checkout, 'pull', '-q');
    write(checkout, 'shared/build.yaml', 'name: shared\nlocal: edit\n');

    const { read, definitions } = await compose(checkout);

    expect(read('.archon/workflows/build.yaml')).toBe('name: shared\nlocal: edit\n');
    expect(definitions.local_files).toEqual([
      { path: '.archon/workflows/build.yaml', change: 'modified' },
    ]);
  });

  // The edits list as `modified`, not `added`: the base read the submodule at its recorded commit.
  test('carry an uncommitted edit inside a submodule, also through a link in it', async () => {
    const { checkout, upstream } = project();
    const pack = join(dirname(upstream), 'pack-repo');
    mkdirSync(pack);
    git(pack, 'init', '-q', '--initial-branch=main');
    write(pack, 'build.yaml', 'name: pack-build\n');
    symlinkSync('build.yaml', join(pack, 'alias.yaml'));
    git(pack, 'add', '-A');
    git(pack, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'pack');
    const allow = ['-c', 'protocol.file.allow=always'];
    git(upstream, ...allow, 'submodule', 'add', '-q', pack, '.archon/workflows/subpack');
    commitAll(upstream, 'submodule');
    git(upstream, 'push', '-q', 'origin', 'dev');
    git(checkout, 'pull', '-q');
    git(checkout, ...allow, 'submodule', 'update', '-q', '--init');
    write(checkout, '.archon/workflows/subpack/build.yaml', 'name: pack-build\nlocal: edit\n');

    const { read, definitions } = await compose(checkout);

    expect(read('.archon/workflows/subpack/build.yaml')).toContain('local: edit');
    expect(read('.archon/workflows/subpack/alias.yaml')).toContain('local: edit');
    expect(definitions.local_files).toEqual([
      { path: '.archon/workflows/subpack/alias.yaml', change: 'modified' },
      { path: '.archon/workflows/subpack/build.yaml', change: 'modified' },
    ]);
  });

  test('follow a chain of links, and an ignored link target, listing each under its path', async () => {
    const { checkout, upstream } = project();
    write(upstream, 'shared/real.yaml', 'name: chained\n');
    symlinkSync('real.yaml', join(upstream, 'shared/hop.yaml'));
    rmSync(join(upstream, '.archon/workflows/build.yaml'));
    symlinkSync('../../shared/hop.yaml', join(upstream, '.archon/workflows/build.yaml'));
    rmSync(join(upstream, '.archon/config.yaml'));
    symlinkSync('../settings.yaml', join(upstream, '.archon/config.yaml'));
    write(upstream, '.gitignore', '.archon/workflows/scratch/\nsettings.yaml\n');
    commitAll(upstream, 'links');
    git(upstream, 'push', '-q', 'origin', 'dev');
    git(checkout, 'pull', '-q');
    write(checkout, 'shared/real.yaml', 'name: chained\nlocal: edit\n');
    write(
      checkout,
      'settings.yaml',
      'aliases: {"@fast": {provider: claude, model: local-model}}\n'
    );

    const { read, definitions } = await compose(checkout);

    expect(read('.archon/workflows/build.yaml')).toContain('local: edit');
    expect(read('.archon/config.yaml')).toContain('local-model');
    expect(definitions.local_files).toEqual([
      { path: '.archon/config.yaml', change: 'modified' },
      { path: '.archon/workflows/build.yaml', change: 'modified' },
    ]);
  });

  test('refuse a local edit to the old target of a link the base retargeted', async () => {
    const { checkout, upstream } = project();
    write(upstream, 'shared/old.yaml', 'name: old\n');
    write(upstream, 'shared/new.yaml', 'name: new\n');
    rmSync(join(upstream, '.archon/workflows/build.yaml'));
    symlinkSync('../../shared/old.yaml', join(upstream, '.archon/workflows/build.yaml'));
    commitAll(upstream, 'old link');
    git(upstream, 'push', '-q', 'origin', 'dev');
    git(checkout, 'pull', '-q');
    rmSync(join(upstream, '.archon/workflows/build.yaml'));
    symlinkSync('../../shared/new.yaml', join(upstream, '.archon/workflows/build.yaml'));
    commitAll(upstream, 'retarget');
    git(upstream, 'push', '-q', 'origin', 'dev');
    write(checkout, 'shared/old.yaml', 'name: old\nlocal: edit\n');

    const error = await refusal(checkout);

    expect(error.message).toContain('.archon/workflows/build.yaml: uncommitted in');
  });

  test('never touch files outside the composition when a tracked directory becomes a link out of the repository', async () => {
    const { checkout, upstream } = project();
    write(upstream, '.archon/scripts/tasks/victim.txt', 'tracked\n');
    commitAll(upstream, 'tasks');
    git(upstream, 'push', '-q', 'origin', 'dev');
    git(checkout, 'pull', '-q');
    const outside = join(dirname(checkout), 'outside');
    write(outside, 'victim.txt', 'outside\n');
    rmSync(join(checkout, '.archon/scripts/tasks'), { recursive: true });
    symlinkSync(outside, join(checkout, '.archon/scripts/tasks'));

    const linked = await withLayeredDefinitions({ checkout }, async composed =>
      lstatSync(join(composed.root, '.archon/scripts/tasks')).isSymbolicLink()
    );

    expect(linked).toBe(true);
    expect(readFileSync(join(outside, 'victim.txt'), 'utf8')).toBe('outside\n');
  });

  test('drop a linked workflow directory the checkout removed', async () => {
    const { checkout, upstream } = project();
    write(upstream, 'shared/flows/linked.yaml', 'name: linked\n');
    symlinkSync('../../shared/flows', join(upstream, '.archon/workflows/linked'));
    commitAll(upstream, 'linked dir');
    git(upstream, 'push', '-q', 'origin', 'dev');
    git(checkout, 'pull', '-q');
    rmSync(join(checkout, '.archon/workflows/linked'));

    const { read, definitions } = await compose(checkout);

    expect(read('.archon/workflows/linked/linked.yaml')).toBeUndefined();
    expect(definitions.local_files).toEqual([
      { path: '.archon/workflows/linked/linked.yaml', change: 'deleted' },
    ]);
  });

  test.skipIf(process.platform === 'win32')(
    'carry a tracked script made executable with its bytes unchanged, listed and at 0755',
    async () => {
      const { checkout } = project();
      chmodSync(join(checkout, '.archon/scripts/check.ts'), 0o755);

      const { mode, definitions } = await withLayeredDefinitions({ checkout }, async composed => ({
        mode: statSync(join(composed.root, '.archon/scripts/check.ts')).mode & 0o777,
        definitions: composed.definitions,
      }));

      expect(mode).toBe(0o755);
      expect(definitions.local_files).toEqual([
        { path: '.archon/scripts/check.ts', change: 'modified' },
      ]);
    }
  );

  test('compare by content alone in a checkout that does not track the executable bit', async () => {
    const { checkout } = project();
    git(checkout, 'config', 'core.fileMode', 'false');
    chmodSync(join(checkout, '.archon/scripts/check.ts'), 0o755);

    const { definitions } = await compose(checkout);

    expect(definitions.local_files).toEqual([]);
  });

  test('read landed bytes through a clean link to a directory, listing nothing', async () => {
    const { checkout, upstream } = project();
    write(upstream, 'shared/flows/linked.yaml', 'name: linked\nversion: old\n');
    symlinkSync('../../shared/flows', join(upstream, '.archon/workflows/linked'));
    commitAll(upstream, 'linked dir');
    git(upstream, 'push', '-q', 'origin', 'dev');
    git(checkout, 'pull', '-q');
    land(upstream, { 'shared/flows/linked.yaml': 'name: linked\nversion: new\n' });

    const { read, definitions } = await compose(checkout);

    expect(read('.archon/workflows/linked/linked.yaml')).toContain('version: new');
    expect(definitions.local_files).toEqual([]);
  });

  test('refuse a local edit to the old target of a link the base retargeted to equal content', async () => {
    const { checkout, upstream } = project();
    write(upstream, 'shared/old.yaml', 'name: same\n');
    write(upstream, 'shared/new.yaml', 'name: same\n');
    rmSync(join(upstream, '.archon/workflows/build.yaml'));
    symlinkSync('../../shared/old.yaml', join(upstream, '.archon/workflows/build.yaml'));
    commitAll(upstream, 'old link');
    git(upstream, 'push', '-q', 'origin', 'dev');
    git(checkout, 'pull', '-q');
    rmSync(join(upstream, '.archon/workflows/build.yaml'));
    symlinkSync('../../shared/new.yaml', join(upstream, '.archon/workflows/build.yaml'));
    commitAll(upstream, 'retarget');
    git(upstream, 'push', '-q', 'origin', 'dev');
    write(checkout, 'shared/old.yaml', 'name: same\nlocal: edit\n');

    const error = await refusal(checkout);

    expect(error.message).toContain('.archon/workflows/build.yaml: uncommitted in');
  });

  const checkDeps = (checkout: string, default_branch: string | null) => ({
    loadConfig: async () => ({
      assistant: 'claude' as const,
      assistants: { claude: {}, codex: {} },
      commands: {},
    }),
    isKnownUser: async () => true,
    projectOf: async () => ({
      id: 'cb-1',
      kind: 'repo' as const,
      name: 'project',
      default_cwd: checkout,
      default_branch,
      repository_url: null,
      storage_key: null,
    }),
    githubDeps: () => ({ store: { getCodebase: async () => null } }),
  });
  const binding = <T>(launch: T) => ({
    file: 'stage.json',
    binding: { runAsUserId: 'operator', launch },
  });
  /** `binding` as a file `trigger add` registered. */
  const registered = <T>(id: string, launch: T) => ({
    ...binding(launch),
    file: join(getTriggersPath(), `${id}.json`),
  });
  const refusedOf = async (read: ReturnType<typeof discoverBindingWorkflows>) => {
    const found = await read;
    if (!('refused' in found)) throw new Error('not refused');
    return found.refused;
  };
  const stage = (name: string, pin = '') =>
    `name: ${name}\ndescription: stage\n${pin}nodes:\n  - id: one\n    bash: echo ${name}\n`;
  const names = async (
    read: Awaited<ReturnType<typeof discoverBindingWorkflows>>
  ): Promise<string[]> => {
    if ('refused' in read) throw new Error(read.refused.problem);
    return read.discovered.workflows.map(entry => entry.workflow.name);
  };

  test("a standalone binding check reads the project's default branch", async () => {
    const { checkout, upstream } = project();
    git(upstream, 'switch', '-qc', 'release', 'dev');
    write(upstream, '.archon/workflows/release-stage.yaml', stage('release-stage'));
    commitAll(upstream, 'release');
    git(upstream, 'push', '-q', 'origin', 'release');
    const deps = checkDeps(checkout, 'release');
    const launch = {
      cwd: checkout,
      workflowName: 'release-stage',
      isolation: { kind: 'default' as const },
    };

    expect(await names(await discoverBindingWorkflows(binding(launch), deps))).toContain(
      'release-stage'
    );
  }, 30_000);

  test("a binding's config is the base's with the checkout's uncommitted edit, not its committed one", async () => {
    const { checkout, upstream } = project();
    const config = (model: string) => `aliases: {"@fast": {provider: claude, model: ${model}}}\n`;
    const read = async () => {
      const found = await discoverBindingWorkflows(
        binding({ cwd: checkout, workflowName: 'build', isolation: { kind: 'default' as const } }),
        {
          ...checkDeps(checkout, 'dev'),
          loadConfig: async (root: string) => ({
            assistant: 'claude',
            assistants: { claude: {}, codex: {} },
            commands: {},
            aliases: (await loadRepoConfig(root)).aliases,
          }),
        }
      );
      if ('refused' in found) throw new Error(found.refused.problem);
      return (await found.config()).aliases?.['@fast']?.model;
    };
    write(checkout, '.archon/config.yaml', config('branch-model'));
    commitAll(checkout, 'on the branch');
    expect(await read()).toBe('old-model');

    write(checkout, '.archon/config.yaml', config('local-model'));
    expect(await read()).toBe('local-model');

    git(checkout, 'checkout', '-q', '.');
    land(upstream, { '.archon/config.yaml': config('landed-model') });
    expect(await read()).toBe('landed-model');
  }, 30_000);

  test('bindings checked in one operation share one read of the base; the next operation reads it afresh', async () => {
    const { checkout, upstream } = project();
    git(upstream, 'switch', '-qc', 'release', 'dev');
    write(upstream, '.archon/workflows/release-stage.yaml', stage('release-stage'));
    commitAll(upstream, 'release');
    git(upstream, 'push', '-q', 'origin', 'release');
    let projectReads = 0;
    const base = checkDeps(checkout, 'release');
    const deps = {
      ...base,
      projectOf: async (_cwd: string) => {
        projectReads += 1;
        return base.projectOf();
      },
    };
    const stageBinding = (workflowName: string) =>
      binding({ cwd: checkout, workflowName, isolation: { kind: 'default' as const } });

    const operation = withOneDefinitionsRead(deps);
    const [first, second] = await Promise.all([
      discoverBindingWorkflows(stageBinding('release-stage'), operation),
      discoverBindingWorkflows(stageBinding('other-stage'), operation),
    ]);
    if (!('discovered' in first) || !('discovered' in second)) throw new Error('refused');
    expect(second.discovered).toBe(first.discovered);
    expect(projectReads).toBe(1);

    // A stage pushed after that operation is seen by the next one.
    write(upstream, '.archon/workflows/later-stage.yaml', stage('later-stage'));
    commitAll(upstream, 'later');
    git(upstream, 'push', '-q', 'origin', 'release');
    const next = await names(
      await discoverBindingWorkflows(stageBinding('later-stage'), withOneDefinitionsRead(deps))
    );
    expect(next).toContain('later-stage');
    expect(projectReads).toBe(2);
  }, 30_000);

  test('a binding check reads the checkout for a workflow pinned in place, with a base that composes', async () => {
    const { checkout, upstream } = project();
    const pinned = (description: string) =>
      `name: inplace\ndescription: ${description}\nworktree:\n  enabled: false\nnodes:\n  - id: one\n    bash: echo one\n`;
    land(upstream, { '.archon/workflows/inplace.yaml': pinned('checkout') });
    git(checkout, 'pull', '-q');
    // Landed after the checkout pulled: the base composes, and the start reads the checkout.
    land(upstream, { '.archon/workflows/inplace.yaml': pinned('landed') });
    const launch = {
      cwd: checkout,
      workflowName: 'inplace',
      isolation: { kind: 'default' as const },
    };

    const read = await discoverBindingWorkflows(binding(launch), checkDeps(checkout, 'dev'));

    if ('refused' in read) throw new Error(read.refused.problem);
    const found = read.discovered.workflows.find(entry => entry.workflow.name === 'inplace');
    expect(found?.workflow.description).toBe('checkout');
  });

  test('a check refuses settings its start cannot compose, from the base or beside an explicit source, unless it runs in place', async () => {
    const { checkout, upstream } = project();
    const source = join(dirname(checkout), 'source');
    write(source, '.archon/workflows/land.yaml', stage('land'));
    write(source, '.archon/workflows/pinned.yaml', stage('pinned', 'worktree: {enabled: false}\n'));
    const check = (workflowName: string, kind: 'default' | 'in-place' = 'default') =>
      discoverBindingWorkflows(
        binding({ cwd: checkout, workflowName, discoveryCwd: source, isolation: { kind } }),
        checkDeps(checkout, 'dev')
      );
    expect(await names(await check('land'))).toContain('land');

    land(upstream, { '.archon/packs/kit.yaml': 'settings: {tone: theirs}\n' });
    write(checkout, '.archon/packs/kit.yaml', 'settings: {tone: mine}\n');

    const fromBase = registered('stage', {
      cwd: checkout,
      workflowName: 'build',
      isolation: { kind: 'default' as const },
    });
    for (const read of [
      check('land'),
      discoverBindingWorkflows(fromBase, checkDeps(checkout, 'dev')),
    ]) {
      const conflict = await refusedOf(read);
      expect(conflict.problem).toContain('.archon/packs/kit.yaml: uncommitted in');
      expect(conflict.fix).toContain('bring the checkout up to date');
      // Settings come from the base whatever the source, so naming a source is no way out.
      expect(conflict.fix).not.toMatch(/--source|discoveryCwd|trigger remove/);
    }
    expect(await names(await check('pinned'))).toContain('pinned');
    expect(await names(await check('land', 'in-place'))).toContain('land');

    git(checkout, 'remote', 'set-url', 'origin', join(dirname(checkout), 'gone.git'));
    expect((await refusedOf(check('land'))).problem).toContain('Cannot read');
  });

  test.each<[string, (at: ReturnType<typeof project>) => void, object, string | null, string]>([
    ['its base missing on the remote', () => {}, { baseOverride: 'nope' }, 'dev', 'baseOverride'],
    [
      'its base missing with no remote',
      ({ checkout }) => git(checkout, 'remote', 'remove', 'origin'),
      { baseOverride: 'nope' },
      'dev',
      'baseOverride',
    ],
    ["the project's base missing", () => {}, {}, 'nope', 'archon project set'],
    [
      'a workflow file changed on both sides',
      ({ checkout, upstream }) => {
        land(upstream, { '.archon/workflows/build.yaml': stage('build') });
        write(checkout, '.archon/workflows/build.yaml', stage('build', 'tags: [mine]\n'));
      },
      {},
      'dev',
      'bring the checkout up to date',
    ],
    [
      'an invalid config on the base',
      ({ upstream }) => land(upstream, { '.archon/config.yaml': 'env: []\n' }),
      {},
      'dev',
      'the copy on origin/dev',
    ],
    [
      'an invalid uncommitted config',
      ({ checkout }) => write(checkout, '.archon/config.yaml', 'env: [\n'),
      {},
      'dev',
      'correct ',
    ],
  ])(
    'a binding refused for %s is fixed there, not removed',
    async (_, breakIt, base, defaultBranch, names) => {
      const at = project();
      breakIt(at);
      const file = registered('stage', {
        cwd: at.checkout,
        workflowName: 'build',
        isolation: { kind: 'worktree' as const, ...base },
      });

      const { problem, fix } = await refusedOf(
        discoverBindingWorkflows(file, checkDeps(at.checkout, defaultBranch))
      );

      expect(fix).toContain(names);
      expect(fix).not.toContain('trigger remove');
      expect(problem).toEndWith(fix);
    }
  );

  test('two bindings that share one failed read of a missing base are each told to correct their own file', async () => {
    const { checkout } = project();
    const deps = withOneDefinitionsRead(checkDeps(checkout, 'dev'));
    const launch = {
      cwd: checkout,
      workflowName: 'build',
      isolation: { kind: 'worktree' as const, baseOverride: 'nope' },
    };
    for (const id of ['one', 'two']) {
      const file = registered(id, launch);
      const { fix } = await refusedOf(discoverBindingWorkflows(file, deps));
      expect(fix).toContain(`a copy of ${file.file} `);
    }
  });

  test('compose a local file that replaces a tracked directory', async () => {
    const { checkout, upstream } = project();
    land(upstream, { '.archon/scripts/lib/x.ts': 'x\n' });
    git(checkout, 'pull', '-q');
    rmSync(join(checkout, '.archon/scripts/lib'), { recursive: true });
    write(checkout, '.archon/scripts/lib', 'now a file\n');

    const { read } = await compose(checkout);

    expect(read('.archon/scripts/lib')).toBe('now a file\n');
    expect(read('.archon/scripts/lib/x.ts')).toBeUndefined();
  });

  test('a binding check reads the checkout for a workflow pinned in place, with no remote', async () => {
    const root = track(realpathSync(mkdtempSync(join(tmpdir(), 'archon-definitions-'))));
    git(root, 'init', '-q');
    write(
      root,
      '.archon/workflows/inplace.yaml',
      stage('inplace', 'worktree:\n  enabled: false\n')
    );
    git(root, 'add', '-A');
    git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base');
    const launch = { cwd: root, workflowName: 'inplace', isolation: { kind: 'default' as const } };

    expect(
      await names(await discoverBindingWorkflows(binding(launch), checkDeps(root, null)))
    ).toContain('inplace');
  });
});

describe("a queued start's worktree base", () => {
  test('refuses definitions from a landing branch the item no longer has', async () => {
    const { checkout, upstream } = project();
    git(upstream, 'push', '-q', 'origin', 'dev:release');
    // Prepared while the item landed on release; the link that gave it release then ended.
    const captured = join(dirname(checkout), 'captured');
    write(captured, '.archon/workflows/stage.yaml', 'name: stage\n');
    const source = await prepareWorkflowSource(
      {
        loadConfig: async () => ({
          assistant: 'claude' as const,
          assistants: { claude: {}, codex: {} },
          commands: {},
        }),
      },
      {
        sourceRoot: captured,
        definitions: {
          from: 'base',
          remote: 'origin',
          branch: 'release',
          commit: 'c'.repeat(40),
          merge_base: 'c'.repeat(40),
          checkout,
          local_files: [],
        },
      }
    );
    const run = {
      id: 'run-1',
      workflow_name: 'build',
      codebase_id: null,
      parent_run_id: null,
      metadata: { workflow_source: preparedWorkflowSourceRecord(source, {}) },
    };
    const codebase = { default_cwd: checkout, default_branch: null };

    const host = async () => ({ env: process.env, user: 'none' as const });
    const refusal = async (refused: Parameters<typeof definitionsStartCommit>[0]) =>
      definitionsStartCommit(refused, codebase, { remoteIdentity: host }).catch(
        (error: unknown) => error
      );
    const refused = await refusal(run);
    expect(refused).toBeInstanceOf(BaseChangedRefusedError);
    expect(String(refused)).toContain("from origin/release, but its base is now 'dev'");
    expect(String(refused)).toEndWith('archon workflow restart --run run-1');
    // A restart refuses a run on a pull request's head, so the refusal does not name one.
    const onHead = String(
      await refusal({ ...run, metadata: { ...run.metadata, pr_head: { pr: { number: 7 } } } })
    );
    expect(onHead).toContain("its base is now 'dev'");
    expect(onHead).toContain('Start it again from its binding');
    expect(onHead).not.toContain('workflow restart');
    // A named base reads no remote, so an identity that cannot be resolved does not stop it.
    const unresolvable = async (): Promise<never> => {
      throw new Error('the App is not installed');
    };
    expect(
      (
        await definitionsStartCommit(run, codebase, {
          baseOverride: 'release',
          remoteIdentity: unresolvable,
        })
      )?.commit
    ).toBe('c'.repeat(40));
  }, 30_000);
});
