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
    'fake/command-block/fake-command-block.yaml':
      'name: fake-command-block\ndescription: Uses a shared command.\nnodes:\n  - id: check\n    command: check\n',
    'fake/command-caller/fake-command-caller.yaml':
      'name: fake-command-caller\ndescription: Includes a block that uses a shared command.\nnodes:\n  - id: shared\n    include: fake-command-block\n',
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
    expect(paths.some(path => path.includes('/fixtures/'))).toBe(false);
  } finally {
    binary = false;
  }
});

test('CHECK-22 INTEG-6 source and binary discovery compile the same shared command', async () => {
  const { discoverWorkflows } = await import('./workflow-discovery');
  const { deriveBundledAncestry } = await import('./telemetry-shape');
  const { validateWorkflowResources } = await import('./validator');
  const { loadCommandPrompt } = await import('./load-command-prompt');
  const { providerRegistry } = await import('@archon/providers');
  const discover = async () => {
    const { workflows, errors } = await discoverWorkflows(null, { providers: providerRegistry });
    expect(errors).toEqual([]);
    const caller = workflows.find(item => item.workflow.name === 'fake-command-caller')!.workflow;
    const block = workflows.find(item => item.workflow.name === 'fake-command-block')!.workflow;
    expect(caller.nodes[0]).toMatchObject({
      id: 'shared__check',
      source: { kind: 'inline', prompt: 'Run the shared check.\n' },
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
      derivedFrom: 'fake-command-caller',
      derivedSimilarity: 'identical',
    });
  } finally {
    binary = false;
  }
});
