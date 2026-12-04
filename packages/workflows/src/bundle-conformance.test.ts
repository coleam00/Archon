// @archon-test-isolated
import { afterAll, expect, mock, spyOn, test } from 'bun:test';
import { mkdtemp, mkdir, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import * as inventory from './defaults/bundle-inventory';
import { writeFakeBundle } from './test-fake-bundle';

const root = await mkdtemp(join(tmpdir(), 'archon-bundle-conformance-'));
const originalHome = process.env.ARCHON_HOME;
process.env.ARCHON_HOME = join(root, 'home');
afterAll(async () => {
  if (originalHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalHome;
  await removeTempTree(root);
});

// One fake pack with every kind of bundled file, plus a fixture that must stay out. The
// source capture reads this tree; the binary capture reads the records built from it.
const bundleRoot = join(root, 'bundle');
const records = await writeFakeBundle(
  bundleRoot,
  {
    'fake/.shared/message.ts': "export const message = 'shared';\n",
    'fake/.shared/policy.md': '# Policy\n',
    'fake/.shared/commands/check.md': 'Run the shared check.\r\n',
    'fake/.shared/commands/both.md': 'Shared loses.\n',
    'fake/shared-block/commands/both.md': 'Own wins.\n',
    'fake/.shared/schemas/result.yaml':
      'type: object\nproperties:\n  ok: { type: boolean }\nrequired: [ok]\n',
    'fake/shared-block/fake-shared-block.yaml':
      'name: fake-shared-block\ndescription: Uses a shared command and a shared schema.\nnodes:\n  - id: check\n    command: check\n    output_format: result\n',
    'fake/shared-caller/fake-shared-caller.yaml':
      'name: fake-shared-caller\ndescription: Includes a block that uses shared pack files.\nnodes:\n  - id: shared\n    include: fake-shared-block\n',
    'fake/.pack/pack.yaml': 'inputs:\n  mode:\n    default: a\n',
    'fake/flow/fake-flow.yaml':
      'name: fake-flow\ndescription: Flow fixture.\nnodes:\n  - id: work\n    command: work\n',
    'fake/flow/commands/work.md': 'Do the work the flow describes.\n',
    'fake/flow/scripts/helper.ts': "import { message } from '../../.shared/message.ts';\n",
    'fake/flow/fixtures/clean.stubs.yaml': 'fixture:\n  expect: completed\n',
  },
  ['fake']
);
// Loaded before the index spy: importing it reads the real tree once, by design.
const actualDefaults = await import('./defaults/bundled-defaults');
spyOn(inventory, 'readBundleIndex').mockResolvedValue(['fake']);
const realPaths = await import('@archon/paths');
mock.module('@archon/paths', () => ({ ...realPaths, getBundledWorkflowsPath: () => bundleRoot }));
let binary = false;
mock.module('./defaults/bundled-defaults', () => ({
  ...actualDefaults,
  ...records,
  isBinaryBuild: () => binary,
}));
const { captureWorkflowSource } = await import('./workflow-source');

async function files(root: string, prefix = ''): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(result, await files(root, relative));
    else result[relative] = await readFile(join(root, relative), 'utf8');
  }
  return result;
}

test('CHECK-22 INTEG-6 source and binary captures contain exactly the same bundled files and bytes', async () => {
  const project = join(root, 'project');
  await mkdir(project);
  const source = await captureWorkflowSource({
    sourceRoot: project,
    captureRoot: join(root, 'source'),
  });
  binary = true;
  try {
    const binaryCapture = await captureWorkflowSource({
      sourceRoot: project,
      captureRoot: join(root, 'binary'),
    });
    const sourceFiles = await files(join(source.anchor.root, 'bundled'));
    const binaryFiles = await files(join(binaryCapture.anchor.root, 'bundled'));
    expect(sourceFiles).toEqual(binaryFiles);
    const paths = Object.keys(sourceFiles);
    expect(paths.some(path => path.endsWith('/fake-flow.yaml'))).toBe(true);
    expect(paths.some(path => path.endsWith('/commands/work.md'))).toBe(true);
    expect(paths.some(path => path.endsWith('/scripts/helper.ts'))).toBe(true);
    expect(paths.some(path => path.endsWith('/.shared/policy.md'))).toBe(true);
    expect(paths.some(path => path.endsWith('/.shared/commands/check.md'))).toBe(true);
    expect(paths.some(path => path.endsWith('/.shared/schemas/result.yaml'))).toBe(true);
    expect(paths.some(path => path.includes('/fixtures/'))).toBe(false);
  } finally {
    binary = false;
  }
});

test('CHECK-22 INTEG-6 source and binary discovery compile the same shared command and schema', async () => {
  const { discoverWorkflows } = await import('./workflow-discovery');
  const { deriveBundledAncestry } = await import('./telemetry-shape');
  const { validateWorkflowResources } = await import('./validator');
  const { loadCommandPrompt } = await import('./load-command-prompt');
  const { providerRegistry } = await import('@archon/providers');
  const discover = async () => {
    const { workflows, errors } = await discoverWorkflows(null, { providers: providerRegistry });
    expect(errors).toEqual([]);
    const caller = workflows.find(item => item.workflow.name === 'fake-shared-caller')!.workflow;
    const block = workflows.find(item => item.workflow.name === 'fake-shared-block')!.workflow;
    expect(caller.nodes[0]).toMatchObject({
      id: 'shared__check',
      source: { kind: 'inline', prompt: 'Run the shared check.\n' },
      output_format: { properties: { ok: { type: 'boolean' } } },
    });
    const command = block.nodes[0];
    if (command?.kind !== 'agent' || command.source.kind !== 'command')
      throw new Error('Expected a packaged command');
    expect(
      await loadCommandPrompt(
        {
          loadConfig: async () => ({
            assistant: 'claude',
            assistants: { claude: {}, codex: {} },
            commands: {},
          }),
        },
        root,
        command.source.name
      )
    ).toEqual({ success: true, content: 'Run the shared check.\n' });
    const issues = await validateWorkflowResources(block, root, providerRegistry, {
      workflowSource: 'bundled',
    });
    expect(issues.filter(issue => issue.field === 'command')).toEqual([]);
    return caller;
  };
  const source = await discover();
  binary = true;
  try {
    const embedded = await discover();
    expect(embedded.nodes).toEqual(source.nodes);
    expect(deriveBundledAncestry(providerRegistry, embedded)).toEqual({
      derivedFrom: 'fake-shared-caller',
      derivedSimilarity: 'identical',
    });
  } finally {
    binary = false;
  }
});

test('the embedded pack prefers a workflow own command over the shared one, as live lookup does', async () => {
  const { resolvePackagedCommand, resolveEmbeddedPackagedCommand } = await import(
    './packaged-command'
  );
  const { liveSourceRoots } = await import('./workflow-discovery');
  const { parsePackagedResourceReference, formatPackagedResourceReference } = await import(
    './packaged-workflow'
  );
  const both = parsePackagedResourceReference(
    formatPackagedResourceReference(
      { source: 'bundled', pack: 'fake', workflow: 'shared-block' },
      'both'
    )
  )!;
  const roots = liveSourceRoots(root);
  expect(resolveEmbeddedPackagedCommand(both)).toMatchObject({ content: 'Own wins.\n' });
  expect(await resolvePackagedCommand(roots, both)).toMatchObject({ content: 'Own wins.\n' });
  binary = true;
  try {
    // A binary reads its embedded records, never a folder at the bundled path.
    const noFolder = { ...roots, bundledWorkflows: join(root, 'no-bundled-folder') };
    expect(await resolvePackagedCommand(noFolder, both)).toMatchObject({ content: 'Own wins.\n' });
  } finally {
    binary = false;
  }
});

test('a captured bundled workflow rediscovers its shared command and schema in both builds', async () => {
  const { discoverWorkflows } = await import('./workflow-discovery');
  const { capturedSourceRoots } = await import('./workflow-source');
  const { providerRegistry } = await import('@archon/providers');
  const project = join(root, 'captured-project');
  await mkdir(project, { recursive: true });
  const frozenFiles = { ...records.BUNDLED_SCRIPT_PACKS.fake!.files };
  for (const build of ['source', 'binary'] as const) {
    binary = build === 'binary';
    try {
      const capture = await captureWorkflowSource({
        sourceRoot: project,
        captureRoot: join(root, `captured-${build}`),
      });
      // What this build embeds now differs from what the run froze; the frozen bytes win.
      // The records are test data here; the build embeds them as constants.
      const files = records.BUNDLED_SCRIPT_PACKS.fake!.files as Record<string, string>;
      files['.shared/commands/check.md'] = 'An upgraded prompt.\n';
      files['.shared/schemas/result.yaml'] = 'type: object\nproperties:\n  ok: { type: string }\n';
      binary = true;
      const { workflows, errors } = await discoverWorkflows(project, {
        providers: providerRegistry,
        sourceRoots: capturedSourceRoots(capture.anchor),
      });
      expect(errors).toEqual([]);
      expect(
        workflows.find(item => item.workflow.name === 'fake-shared-caller')?.workflow.nodes[0]
      ).toMatchObject({
        source: { kind: 'inline', prompt: 'Run the shared check.\n' },
        output_format: { properties: { ok: { type: 'boolean' } } },
      });
    } finally {
      binary = false;
      Object.assign(records.BUNDLED_SCRIPT_PACKS.fake!.files, frozenFiles);
    }
  }
});

test('a bundled sub-run may target a bundled block that names a shared schema', async () => {
  const { validateWorkflowResources } = await import('./validator');
  const { providerRegistry } = await import('@archon/providers');
  const { makeTestWorkflow } = await import('./test-utils');
  const parent = makeTestWorkflow({
    name: 'fake-parent',
    nodes: [{ id: 'child', workflow: 'fake-shared-block' }],
  });
  const issues = await validateWorkflowResources(parent, root, providerRegistry, {
    workflowSource: 'bundled',
  });
  expect(issues.filter(issue => issue.field === 'workflow')).toEqual([]);
});
