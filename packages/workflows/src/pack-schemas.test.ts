// @archon-test-isolated
import { expect, test } from 'bun:test';
import * as fs from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { normalizeJsonSchemaForOpenAiStrict } from '@archon/provider-contract';
import { providerRegistry } from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { parseWorkflow } from './loader';
import { embeddedPackSchemas } from './pack-schemas';
import { discoverWorkflows, liveSourceRoots } from './workflow-discovery';
import { validateStructuredOutput } from './structured-output';
import type { DagNode } from './schemas';

registerBuiltinProviders();
const root = trackTempRoots();
const schema = {
  type: 'object',
  properties: { approved: { type: 'boolean' } },
  required: ['approved'],
  additionalProperties: false,
};
const schemaPath = '.shared/schemas/check.yaml';
const node = (output_format: unknown) => ({ id: 'check', prompt: 'Check.', output_format });
function yaml(name: string, nodes: unknown[]) {
  return JSON.stringify({ name, description: 'Test schema', provider: 'codex', nodes });
}
const parseContext = {
  pack: { key: 'pack', source: 'project' as const },
  schemas: embeddedPackSchemas({
    kind: 'embedded',
    label: 'pack',
    files: { [schemaPath]: JSON.stringify(schema) },
  }),
};
function parse(nodes: unknown[]) {
  return parseWorkflow(yaml('test', nodes), 'test.yaml', providerRegistry, undefined, parseContext);
}

async function fixture(files: Record<string, string>) {
  const cwd = root(await fs.mkdtemp(join(tmpdir(), 'archon-schema-')));
  const pack = join(cwd, '.archon', 'workflows', 'pack');
  for (const [path, text] of Object.entries(files)) {
    const fullPath = join(pack, path);
    await fs.mkdir(dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, text);
  }
  const sourceRoots = { ...liveSourceRoots(cwd), globalWorkflows: join(cwd, 'global') };
  const discover = () =>
    discoverWorkflows(cwd, { providers: providerRegistry, loadDefaults: false, sourceRoots });
  return { cwd, pack, discover };
}

test('CHECK-15 INTEG-5 named schemas load across blocks and each node owns its mapping', async () => {
  const { discover } = await fixture({
    [schemaPath]: JSON.stringify(schema),
    'named/named.yaml': yaml('named', [node('check'), { ...node('check'), id: 'second' }]),
    'other/other.yaml': yaml('other', [node('check')]),
    'grouped/grouped.yaml': `name: grouped
description: A named schema inside a loop group.
nodes:
  - id: group
    loop_group:
      until_bash: 'true'
      max_iterations: 2
      nodes:
        - id: inner
          prompt: Check inside the group.
          output_format: check
`,
  });
  const result = await discover();
  expect(result.errors).toEqual([]);
  const nodes = (name: string) =>
    result.workflows.find(item => item.workflow.name === name)!.workflow.nodes;
  const [named, second] = nodes('named');
  const [other] = nodes('other');
  for (const candidate of [named, second, other]) expect(candidate?.output_format).toEqual(schema);
  expect(nodes('grouped')[0]).toMatchObject({ loop_group: { nodes: [{ output_format: schema }] } });

  // Each node holds its own copy, down to nested objects.
  const nested = (named?.output_format?.properties as typeof schema.properties).approved;
  nested.type = 'number';
  for (const candidate of [second, other]) expect(candidate?.output_format).toEqual(schema);
});

test('CHECK-16 a named schema decides output exactly as the same inline schema', () => {
  const named = parse([node('check')]).workflow!;
  const inline = parse([node(schema)]).workflow!;
  const output = (workflow: typeof named) => (workflow.nodes[0] as DagNode).output_format!;
  expect(output(named)).toEqual(output(inline));
  expect(normalizeJsonSchemaForOpenAiStrict(output(named))).toEqual(
    normalizeJsonSchemaForOpenAiStrict(schema)
  );
  expect(validateStructuredOutput({ approved: 1 }, output(named)).valid).toBe(false);
  const consumer = { id: 'use', depends_on: ['check'], prompt: 'Read $check.output.no_such_field' };
  expect(parse([node('check'), consumer]).error?.error).toContain('no_such_field');
});

test('CHECK-17 INTEG-5 a bad schema fails only the workflows naming it, with its path', async () => {
  const { discover, pack } = await fixture({
    '.shared/schemas/list.yaml': '- item',
    '.shared/schemas/broken.yaml': 'type: [',
    '.shared/schemas/nonsense.yaml': 'type: nonsense',
    '.shared/schemas/unused.yaml': 'type: nonsense',
    '.shared/schemas/wrong-ext.yml': JSON.stringify(schema),
    'bad-path/bad-path.yaml': yaml('bad-path', [node('../other/check')]),
    'inline/inline.yaml': yaml('inline', [node(schema)]),
    ...Object.fromEntries(
      ['missing', 'list', 'broken', 'nonsense', 'wrong-ext'].map(name => [
        `${name}/${name}.yaml`,
        yaml(name, [node(name)]),
      ])
    ),
  });
  const { errors, workflows } = await discover();
  // A broken schema no workflow names fails nothing.
  expect(workflows.map(entry => entry.workflow.name)).toEqual(['inline']);
  const diagnostic = (name: string) =>
    errors.find(error => error.filename === `${name}.yaml`)?.error;
  for (const name of ['missing', 'list', 'broken', 'nonsense', 'wrong-ext']) {
    expect(diagnostic(name)).toContain(join(pack, '.shared', 'schemas', `${name}.yaml`));
  }
  expect(diagnostic('bad-path')).toContain("invalid schema name '../other/check'");
});

test('CHECK-20 INTEG-5 schemas require a packaged workflow, and the refusal keeps the declared name', () => {
  const result = parseWorkflow(yaml('declared', [node('check')]), 'file.yaml', providerRegistry);
  expect(result.error?.error).toContain('named schemas need a packaged workflow');
  expect(result.error?.workflowName).toBe('declared');
});
