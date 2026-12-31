import { expect, test } from 'bun:test';
import * as fs from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { providerRegistry } from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { discoverWorkflows } from './workflow-discovery';
import { DEFAULT_WORKFLOW_SOURCE_CONFIG, liveSourceRoots } from './workflow-source';
import { validateWorkflowResources } from './validator';

registerBuiltinProviders();
const root = trackTempRoots();
const schema = {
  type: 'object',
  properties: { approved: { type: 'boolean' } },
  required: ['approved'],
  additionalProperties: false,
};

async function fixture(files: Record<string, string>) {
  const cwd = root(await fs.mkdtemp(join(tmpdir(), 'archon-include-only-')));
  const pack = join(cwd, '.archon', 'workflows', 'pack');
  for (const [path, text] of Object.entries(files)) {
    const fullPath = join(pack, path);
    await fs.mkdir(dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, text);
  }
  const sourceRoots = {
    ...liveSourceRoots(cwd, DEFAULT_WORKFLOW_SOURCE_CONFIG),
    globalWorkflows: join(cwd, 'global'),
  };
  const discover = () => discoverWorkflows(cwd, { loadDefaults: false, sourceRoots });
  return { cwd, pack, discover };
}

test('CHECK-12 INTEG-3 discovers and validates resources of an include-only block', async () => {
  const { discover, cwd, pack } = await fixture({
    'block/block.yaml': JSON.stringify({
      name: 'block',
      description: 'Include only',
      provider: 'codex',
      inputs: { implementor: { session: true } },
      nodes: [
        {
          id: 'fix',
          command: 'fix',
          context: { resume: '$INPUTS.implementor' },
          output_format: schema,
        },
        { id: 'script', script: 'verify', runtime: 'bun', depends_on: ['fix'] },
      ],
    }),
    'block/commands/fix.md': 'Fix.',
    'block/scripts/verify.ts': 'export {}',
  });
  const { workflows, errors } = await discover();
  expect(errors).toEqual([]);
  const [block] = workflows;
  expect(block?.workflow.inputs?.implementor?.session).toBe(true);
  expect(await validateWorkflowResources(block!.workflow, cwd, providerRegistry)).toEqual([]);
  await fs.unlink(join(pack, 'block', 'commands', 'fix.md'));
  await fs.unlink(join(pack, 'block', 'scripts', 'verify.ts'));
  const issues = await validateWorkflowResources(block!.workflow, cwd, providerRegistry);
  expect(issues).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ field: 'command', level: 'error' }),
      expect.objectContaining({ field: 'script', level: 'error' }),
    ])
  );
});
