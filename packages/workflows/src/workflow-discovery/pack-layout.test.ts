import { afterAll, describe, expect, it } from 'bun:test';
import { mkdir, mkdtemp, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { removeTempTree } from '@archon/paths/test-utils';
import { workflowPackManifestSchema } from '@archon/plugin-manifest';
import { MAX_DISCOVERY_DEPTH } from '../command-validation';
import { readPackWorkflowFolders, yamlCountError } from './pack-layout';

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
  const listing = await readPackWorkflowFolders(root, 't');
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
      // Data YAML below a folder with none of its own never becomes a workflow.
      'tests/cases/example.yaml': 'expected: passed\n',
      '.shared/scripts/a.ts': '',
      'fixtures/case/x.yaml': '',
    });
    expect(await listed(root)).toEqual([
      { kind: 'empty', folder: 'docs' },
      { kind: 'workflow', folder: 'main', filename: 'main.yaml' },
      { kind: 'empty', folder: 'tests' },
    ]);
  });

  it('reads a group folder holding a YAML file named after it as a workflow, one level deep (#7302)', async () => {
    const root = await pack({
      'flows/main/main.yaml': '',
      'steps/a/a.yaml': '',
      'steps/b/b.yaml': '',
      'steps/b/other.yaml': '',
      'steps/notes/draft.yaml': '',
      'steps/fixtures/case.yaml': '',
      'assets/img/logo.png': '',
      'deep/group/sub/x.yaml': '',
    });
    expect(await listed(root)).toEqual([
      { kind: 'empty', folder: 'assets' },
      { kind: 'empty', folder: 'deep' },
      { kind: 'workflow', folder: 'flows/main', filename: 'main.yaml' },
      { kind: 'workflow', folder: 'steps/a', filename: 'a.yaml' },
      { kind: 'error', folder: 'steps/b', error: yamlCountError('t/steps/b', 2).error },
      { kind: 'empty', folder: 'steps/notes' },
    ]);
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
