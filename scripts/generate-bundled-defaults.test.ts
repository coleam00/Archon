/**
 * Integration tests for bundled-data rendering and the untracked-file policy.
 *
 * Drives bundledDataSource in process against an isolated mkdtempSync git repo. The
 * expensive git init/add/commit template repo is built ONCE per file; every scenario gets
 * its own working copy via an in-process recursive fs copy.
 */
import { describe, it, expect, afterAll } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import type { BundledScriptPack } from '../packages/workflows/src/defaults/bundled-script-pack';
import {
  collectBundleSources,
  readBundleRecords,
} from '../packages/workflows/src/defaults/bundle-inventory';
import { removeTempTree } from '@archon/paths/test-utils';
import { bundledDataSource, type UntrackedPackFiles } from './generate-bundled-defaults';

const INDEX_REL = 'packages/workflows/src/defaults/bundle-index.json';

function runGit(repoRoot: string, args: string[]): void {
  const result = spawnSync('git', args, { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr?.toString() ?? ''}`);
  }
}

const BASE_PACK = 'base-pack';

/** Create a temp git repo with one tracked packaged workflow and its command, committed. */
function createTemplateRepo(): string {
  const repoRoot = mkdtempSync(join(tmpdir(), 'bundled-defaults-template-'));
  const flow = join(repoRoot, '.archon/workflows', BASE_PACK, 'tracked-flow');
  mkdirSync(join(flow, 'commands'), { recursive: true });
  mkdirSync(join(repoRoot, 'packages/workflows/src/defaults'), { recursive: true });
  writeFileSync(join(flow, 'commands/tracked-command.md'), '# Tracked\n');
  writeFileSync(join(flow, 'tracked-workflow.yaml'), 'name: tracked-workflow\n');
  writeFileSync(join(repoRoot, INDEX_REL), JSON.stringify({ packs: [BASE_PACK] }));
  runGit(repoRoot, ['init']);
  runGit(repoRoot, ['add', '.']);
  runGit(repoRoot, [
    '-c',
    'user.email=test@example.com',
    '-c',
    'user.name=Test',
    'commit',
    '-m',
    'init',
  ]);
  return repoRoot;
}

let templateRepo: string | null = null;

/** Build the committed template repo lazily, exactly once for the whole file. */
function getTemplateRepo(): string {
  if (templateRepo === null) {
    templateRepo = createTemplateRepo();
  }
  return templateRepo;
}

afterAll(async () => {
  if (templateRepo !== null) {
    await removeTempTree(templateRepo);
    templateRepo = null;
  }
});

/** Cheap in-process clone of the committed template repo (no git spawns). */
function createRepo(packs: string[] = [BASE_PACK]): string {
  const repoRoot = mkdtempSync(join(tmpdir(), 'bundled-defaults-test-'));
  cpSync(getTemplateRepo(), repoRoot, { recursive: true });
  if (packs.length !== 1 || packs[0] !== BASE_PACK)
    writeFileSync(join(repoRoot, INDEX_REL), JSON.stringify({ packs }));
  return repoRoot;
}

type Rendered = { source: string; error?: undefined } | { source?: undefined; error: string };

async function render(
  repoRoot: string,
  untracked: UntrackedPackFiles = 'refuse'
): Promise<Rendered> {
  try {
    return { source: await bundledDataSource(repoRoot, untracked) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** Writes the rendered module into the fixture repo and imports it. */
async function load<T>(repoRoot: string, source: string): Promise<T> {
  const path = join(repoRoot, 'bundled-data.generated.ts');
  writeFileSync(path, source);
  return (await import(path)) as T;
}

type Generated = { BUNDLED_SCRIPT_PACKS: Record<string, BundledScriptPack> };

describe('bundledDataSource', () => {
  it('ignores unindexed packs and fails when an indexed pack is missing', async () => {
    const repoRoot = createRepo();
    try {
      const privatePack = join(repoRoot, '.archon/workflows/client/private');
      mkdirSync(privatePack, { recursive: true });
      writeFileSync(join(privatePack, 'client.yaml'), 'name: private-client-workflow\n');
      // Unindexed content is not inspected, including its untracked status.
      const { source } = await render(repoRoot);
      expect(source).toContain('tracked-workflow');
      expect(source).not.toContain('private-client-workflow');
      writeFileSync(
        join(repoRoot, INDEX_REL),
        JSON.stringify({ packs: [BASE_PACK, 'missing-pack'] })
      );
      expect((await render(repoRoot)).error).toContain(
        'Indexed bundle pack "missing-pack" directory not found'
      );
    } finally {
      await removeTempTree(repoRoot);
    }
  });

  it('embeds tracked and staged-but-uncommitted files, as the records a source build reads', async () => {
    const repoRoot = createRepo([BASE_PACK, 'author-pack']);
    try {
      const stagedDir = join(repoRoot, '.archon/workflows', BASE_PACK, 'staged-draft');
      mkdirSync(stagedDir, { recursive: true });
      writeFileSync(join(stagedDir, 'staged-draft.yaml'), 'name: staged-draft\n');
      const packageDir = join(repoRoot, '.archon/workflows/author-pack/release-flow');
      mkdirSync(join(packageDir, 'commands'), { recursive: true });
      mkdirSync(join(packageDir, 'scripts/helpers'), { recursive: true });
      writeFileSync(
        join(packageDir, 'release.yml'),
        'name: release\ndescription: release\nnodes:\n  - id: run\n    command: prepare\n'
      );
      writeFileSync(join(packageDir, 'commands/prepare.md'), '# Prepare the release\n');
      writeFileSync(join(packageDir, 'scripts/publish.ts'), "console.log('published');\n");
      writeFileSync(join(packageDir, 'scripts/helpers/announce.py'), "print('announced')\n");
      // Staged is not untracked; nothing is committed after init.
      runGit(repoRoot, [
        'add',
        `.archon/workflows/${BASE_PACK}/staged-draft`,
        '.archon/workflows/author-pack',
      ]);

      const { source, error } = await render(repoRoot);
      expect(error).toBeUndefined();
      expect(source).toContain('tracked-command');
      expect(source).toContain('staged-draft');

      const embedded = await load<Generated & Record<string, unknown>>(repoRoot, source ?? '');
      const bundle = embedded.BUNDLED_SCRIPT_PACKS['author-pack'];
      expect(bundle.scripts['__archon_pack__bundled:author-pack:release-flow::announce']).toEqual({
        path: 'release-flow/scripts/helpers/announce.py',
        runtime: 'uv',
      });
      expect(bundle.files['release-flow/scripts/helpers/announce.py']).toBe("print('announced')\n");

      // The embedded literals are exactly the records a source build reads, in the same
      // key order: name resolution and telemetry matching iterate them.
      const records = await readBundleRecords(
        await collectBundleSources(join(repoRoot, '.archon/workflows'), [BASE_PACK, 'author-pack'])
      );
      for (const [exportName, record] of [
        ['BUNDLED_COMMANDS', records.commands],
        ['BUNDLED_WORKFLOWS', records.workflows],
        ['BUNDLED_WORKFLOW_PATHS', records.workflowPaths],
        ['BUNDLED_WORKFLOW_OWNERS', records.workflowOwners],
        ['BUNDLED_SCRIPT_PACKS', records.scriptPacks],
      ] as const) {
        expect(JSON.stringify(embedded[exportName])).toBe(JSON.stringify(record));
      }
    } finally {
      await removeTempTree(repoRoot);
    }
  });

  it('refuses an untracked pack file for a release and embeds it for a test binary', async () => {
    const repoRoot = createRepo([BASE_PACK, 'author-pack']);
    try {
      const packageDir = join(repoRoot, '.archon/workflows/author-pack/release-flow');
      mkdirSync(packageDir, { recursive: true });
      writeFileSync(
        join(packageDir, 'release.yml'),
        'name: release\ndescription: release\nnodes:\n  - id: run\n    prompt: hi\n'
      );
      const shared = join(repoRoot, '.archon/workflows/author-pack/.shared/nested');
      mkdirSync(shared, { recursive: true });
      writeFileSync(join(shared, 'helper.py'), 'value = 1\n');

      const { error } = await render(repoRoot, 'refuse');
      expect(error).toContain('untracked files');
      expect(error).toContain('.archon/workflows/author-pack/release-flow/release.yml');
      expect(error).toContain('author-pack/.shared/nested/helper.py');

      const { source } = await render(repoRoot, 'embed');
      const bundle = (await load<Generated>(repoRoot, source ?? '')).BUNDLED_SCRIPT_PACKS[
        'author-pack'
      ];
      expect(bundle.files['.shared/nested/helper.py']).toBe('value = 1\n');
    } finally {
      await removeTempTree(repoRoot);
    }
  });

  it('includes tracked shared modules and documents, excludes other files and runnable keys', async () => {
    const repoRoot = createRepo([BASE_PACK, 'author-pack']);
    try {
      const pack = join(repoRoot, '.archon/workflows/author-pack');
      mkdirSync(join(pack, '.shared/nested'), { recursive: true });
      mkdirSync(join(pack, '.shared/__pycache__'), { recursive: true });
      mkdirSync(join(pack, '.shared/policy'), { recursive: true });
      mkdirSync(join(pack, 'release/scripts/group/deeper'), { recursive: true });
      writeFileSync(join(pack, 'release/release.yaml'), 'name: release\n');
      writeFileSync(join(pack, 'release/scripts/group/main.ts'), 'console.log("ok");\n');
      writeFileSync(join(pack, 'release/scripts/group/deeper/ignored.ts'), 'ignored');
      writeFileSync(join(pack, '.shared/__init__.py'), '');
      writeFileSync(join(pack, '.shared/nested/helper.ts'), 'export const value = 1;\r\n');
      writeFileSync(join(pack, '.shared/nested/helper.js'), 'export const value = 2;\n');
      writeFileSync(join(pack, '.shared/__pycache__/helper.pyc'), 'bytecode');
      writeFileSync(join(pack, '.shared/data.json'), '{}');
      writeFileSync(join(pack, '.shared/policy/rule.md'), 'Rule.\n');
      runGit(repoRoot, ['add', '.archon/workflows/author-pack']);
      const { source, error } = await render(repoRoot);
      expect(error).toBeUndefined();
      const bundle = (await load<Generated>(repoRoot, source ?? '')).BUNDLED_SCRIPT_PACKS[
        'author-pack'
      ];
      expect(bundle.files).toEqual({
        '.shared/__init__.py': '',
        '.shared/nested/helper.ts': 'export const value = 1;\n',
        '.shared/nested/helper.js': 'export const value = 2;\n',
        '.shared/policy/rule.md': 'Rule.\n',
        'release/scripts/group/main.ts': 'console.log("ok");\n',
      });
      expect(Object.keys(bundle.scripts)).toEqual([
        '__archon_pack__bundled:author-pack:release::main',
      ]);
    } finally {
      await removeTempTree(repoRoot);
    }
  });

  it.skipIf(process.platform === 'win32').each(['file', 'dir'] as const)(
    'rejects a shared %s symlink instead of silently omitting it',
    async kind => {
      const repoRoot = createRepo([BASE_PACK, 'author-pack']);
      try {
        const shared = join(repoRoot, '.archon/workflows/author-pack/.shared');
        mkdirSync(shared, { recursive: true });
        const target = join(repoRoot, 'module-target');
        if (kind === 'dir') mkdirSync(target);
        else writeFileSync(target, 'export const value = 1;\n');
        const linked = join(shared, kind === 'dir' ? 'nested' : 'helper.ts');
        symlinkSync(target, linked, kind);
        runGit(repoRoot, ['add', '.archon/workflows/author-pack']);
        const { error } = await render(repoRoot);
        expect(error).toContain('Shared file symlinks are not supported');
        expect(error).toContain(linked);
      } finally {
        await removeTempTree(repoRoot);
      }
    }
  );
});
