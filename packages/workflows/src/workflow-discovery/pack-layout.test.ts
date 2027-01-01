import { afterAll, describe, expect, it } from 'bun:test';
import { mkdir, mkdtemp, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { removeTempTree } from '@archon/paths/test-utils';
import { workflowPackManifestSchema } from '@archon/plugin-manifest';
import { MAX_DISCOVERY_DEPTH } from '../command-validation';
import { liveFiles } from './files';
import { loosePackFiles, readPackWorkflowFolders, yamlCountError } from './pack-layout';

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots) await removeTempTree(root);
});

async function pack(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'pack-layout-'));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

async function listed(root: string) {
  const listing = await readPackWorkflowFolders(liveFiles, root, 't');
  if ('error' in listing) throw new Error(listing.error.error);
  return listing.folders.map(entry =>
    entry.kind === 'workflow'
      ? { kind: entry.kind, folder: entry.folder, filename: entry.filename }
      : entry.kind === 'error'
        ? { kind: entry.kind, folder: entry.folder, error: entry.error.error }
        : entry
  );
}

describe('readPackWorkflowFolders', () => {
  it('lists workflow folders at the pack root as before', async () => {
    const root = await pack({
      'main/main.yaml': '',
      'main/commands/x.md': '',
      'docs/readme.md': '',
      // A folder the pack does not declare as a group is never read deeper.
      'tests/cases/cases.yaml': 'expected: passed\n',
      'steps/a/a.yaml': '',
      '.shared/scripts/a.ts': '',
      'fixtures/case/x.yaml': '',
    });
    expect(await listed(root)).toEqual([
      { kind: 'empty', folder: 'docs' },
      { kind: 'workflow', folder: 'main', filename: 'main.yaml' },
      { kind: 'empty', folder: 'steps' },
      { kind: 'empty', folder: 'tests' },
    ]);
  });

  it('reads each declared group one level deep, with any file name (#7302)', async () => {
    const root = await pack({
      '.pack/pack.yaml': 'groups: [flows, steps]\n',
      'flows/main/main.yaml': '',
      'steps/a/block.yaml': '',
      'steps/b/one.yaml': '',
      'steps/b/two.yaml': '',
      'steps/notes/readme.md': '',
      'steps/fixtures/case.yaml': '',
      'steps/c/deeper/x.yaml': '',
      'tests/cases/cases.yaml': 'expected: passed\n',
    });
    expect(await listed(root)).toEqual([
      { kind: 'workflow', folder: 'flows/main', filename: 'main.yaml' },
      { kind: 'workflow', folder: 'steps/a', filename: 'block.yaml' },
      { kind: 'error', folder: 'steps/b', error: yamlCountError('t/steps/b', 2).error },
      { kind: 'empty', folder: 'steps/c' },
      { kind: 'empty', folder: 'steps/notes' },
      { kind: 'empty', folder: 'tests' },
    ]);
  });

  it('refuses a declared group that is missing or holds YAML of its own', async () => {
    const root = await pack({
      '.pack/pack.yaml': 'groups: [flows, steps]\n',
      'steps/stray.yaml': '',
      'steps/a/a.yaml': '',
    });
    const folders = await listed(root);
    expect(folders.map(entry => [entry.kind, entry.folder])).toEqual([
      ['error', 'flows'],
      ['error', 'steps'],
    ]);
  });

  it('lists only the root when the declaration does not read, and carries its error when nothing is found there', async () => {
    const declaration = { '.pack/pack.yaml': 'groups: flows\n', 'flows/main/main.yaml': '' };
    // Each root workflow fails on the declaration itself when it loads.
    expect(await listed(await pack({ ...declaration, 'main/main.yaml': '' }))).toEqual([
      { kind: 'empty', folder: 'flows' },
      { kind: 'workflow', folder: 'main', filename: 'main.yaml' },
    ]);
    const folders = await listed(await pack(declaration));
    expect(folders.map(entry => [entry.kind, entry.folder])).toEqual([
      ['empty', 'flows'],
      ['error', '.pack'],
    ]);
  });
});

describe('loosePackFiles', () => {
  const loose = async (files: Record<string, string>, name = 'kit') => {
    const root = await pack(files);
    return { root, found: await loosePackFiles(liveFiles, root, name) };
  };

  it('names each YAML file directly in a declared pack and the path it belongs at', async () => {
    const { root, found } = await loose({
      '.pack/pack.yaml': '',
      'hello.yaml': '',
      'bye.yml': '',
      'README.md': '',
      'other/other.yaml': '',
    });
    expect(found).toHaveLength(2);
    for (const [i, [file, target]] of [
      ['bye.yml', 'bye/bye.yml'],
      ['hello.yaml', 'hello/hello.yaml'],
    ].entries()) {
      expect(found[i]?.message).toContain(join(root, file));
      expect(found[i]?.hint).toContain(join(root, target));
    }
  });

  it('counts a declaration that does not read as one', async () => {
    const { found } = await loose({ '.pack/pack.yaml': 'groups: flows\n', 'hello.yaml': '' });
    expect(found).toHaveLength(1);
  });

  it('leaves a grouping folder and a reserved folder alone', async () => {
    const declared = { '.pack/pack.yaml': '', 'hello.yaml': '' };
    expect((await loose({ 'hello.yaml': '' })).found).toEqual([]);
    expect((await loose(declared, 'defaults')).found).toEqual([]);
  });

  it('names only workflows in a folder with a manifest, which may be a whole repository', async () => {
    const { root, found } = await loose({
      'archon-plugin.json': '{}',
      // No description: a workflow with a mistake in it is still one.
      'hello.yaml': 'name: greet\nnodes:\n  - id: a\n    bash: echo hi\n',
      'docker-compose.yaml': 'services:\n  db:\n    image: postgres\n',
      'kind.yaml': 'kind: Cluster\nnodes:\n  - role: control-plane\n',
      'broken.yaml': 'nodes: [\n',
    });
    expect(found.map(file => file.unloadedName)).toEqual(['greet']);
    expect(found[0]?.message).toContain(join(root, 'hello.yaml'));
    expect(found[0]?.hint).toContain(join(root, 'hello', 'hello.yaml'));
  });
});

// The manifest cannot import the layout's depth, so this keeps the two in agreement.
it('a manifest entrypoint may name a workflow folder exactly as deep as the layout reads', () => {
  const entrypoint = (groups: number) =>
    workflowPackManifestSchema.safeParse({
      schemaVersion: 1,
      kind: 'workflow-pack',
      name: 'kit',
      description: 'd',
      entrypoints: { main: `${'g/'.repeat(groups)}main/main.yaml` },
    }).success;
  expect(entrypoint(MAX_DISCOVERY_DEPTH)).toBe(true);
  expect(entrypoint(MAX_DISCOVERY_DEPTH + 1)).toBe(false);
});
