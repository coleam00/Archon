// @archon-test-isolated
import { afterAll, expect, mock, spyOn, test } from 'bun:test';
import { mkdtemp, mkdir, readdir, readFile, writeFile, unlink, rmdir } from 'node:fs/promises';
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
const bundleIndex = spyOn(inventory, 'readBundleIndex').mockResolvedValue(['fake']);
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

test('CHECK-19 unreadable bundled schemas leave script discovery available across packs', async () => {
  const { discoverWorkflows, liveSourceRoots } = await import('./workflow-discovery');
  const { providerRegistry } = await import('@archon/providers');
  const bundled = join(root, 'schema-errors');
  const scripted = (name: string) =>
    `name: ${name}\ndescription: Script fixture\nnodes:\n  - id: work\n    script: helper\n    runtime: bun\n`;
  await writeFakeBundle(
    bundled,
    {
      'broken/.shared/schemas/check.yaml': 'type: object',
      'broken/one/one.yaml':
        'name: broken-one\ndescription: Broken pack\nnodes:\n  - id: test\n    prompt: Check\n    output_format: check\n',
      'broken/two/two.yaml':
        'name: broken-two\ndescription: Broken pack\nnodes:\n  - id: test\n    prompt: Check\n',
      'healthy/flow/bundled-script.yaml': scripted('bundled-script'),
      'healthy/flow/scripts/helper.ts': 'export {}',
    },
    ['broken', 'healthy']
  );
  const brokenSchemas = join(bundled, 'broken', '.shared', 'schemas');
  await unlink(join(brokenSchemas, 'check.yaml'));
  await rmdir(brokenSchemas);
  await writeFile(brokenSchemas, 'regular file');

  const cwd = join(root, 'schema-errors-project');
  const project = join(cwd, '.archon', 'workflows', 'project', 'flow');
  await mkdir(join(project, 'scripts'), { recursive: true });
  await writeFile(join(project, 'project-script.yaml'), scripted('project-script'));
  await writeFile(join(project, 'scripts', 'helper.ts'), 'export {}');
  bundleIndex.mockResolvedValue(['broken', 'healthy']);
  try {
    const { workflows, errors } = await discoverWorkflows(cwd, {
      providers: providerRegistry,
      sourceRoots: { ...liveSourceRoots(cwd), bundledWorkflows: bundled },
    });
    expect(workflows.map(entry => entry.workflow.name).sort()).toEqual([
      'bundled-script',
      'project-script',
    ]);
    expect(errors.map(error => error.filename).sort()).toEqual(['one.yaml', 'two.yaml']);
    for (const error of errors) {
      expect(error.error).toContain(brokenSchemas);
      expect(error).toMatchObject({ errorType: 'read_error', cause: { code: 'ENOTDIR' } });
    }
  } finally {
    bundleIndex.mockResolvedValue(['fake']);
  }
});
