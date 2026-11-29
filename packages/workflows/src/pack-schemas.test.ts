// @archon-test-isolated
import { expect, spyOn, test } from 'bun:test';
import * as fs from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { normalizeJsonSchemaForOpenAiStrict } from '@archon/provider-contract';
import { providerRegistry } from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { parseWorkflow } from './loader';
import { loadPackSchemas, parsePackSchemas } from './pack-schemas';
import { discoverWorkflows, liveSourceRoots } from './workflow-discovery';
import { validateWorkflowResources } from './validator';
import { validateStructuredOutput } from './structured-output';
import { dryRunWorkflow } from './dry-run-test-utils';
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
  schemas: parsePackSchemas([[schemaPath, JSON.stringify(schema)]], 'pack'),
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
    'inline/inline.yaml': `name: inline
description: Anchored schema fixture.
nodes:
  - id: check
    prompt: Check.
    output_format: &check ${JSON.stringify(schema)}
  - id: second
    prompt: Check again.
    output_format: *check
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
  const [named, second, other, inline, anchor, group] = [
    ...result.workflows.find(item => item.workflow.name === 'named')!.workflow.nodes,
    ...result.workflows.find(item => item.workflow.name === 'other')!.workflow.nodes,
    ...result.workflows.find(item => item.workflow.name === 'inline')!.workflow.nodes,
  ];
  for (const candidate of [named, second, other, inline, anchor])
    expect(candidate?.output_format).toEqual(schema);
  expect(group).toMatchObject({ loop_group: { nodes: [{ output_format: schema }] } });
  const property = (named?.output_format?.properties as typeof schema.properties).approved;
  property.type = 'number';
  for (const candidate of [second, other, inline]) expect(candidate?.output_format).toEqual(schema);
});

test('CHECK-16 named and inline schemas produce identical output decisions', async () => {
  const generated = (output: unknown) => parse([node(output)]).workflow!;
  const first = generated('check');
  const second = generated(schema);
  for (const result of [first, second]) {
    const output = (result.nodes[0] as DagNode).output_format!;
    expect(normalizeJsonSchemaForOpenAiStrict(output)).toEqual(
      normalizeJsonSchemaForOpenAiStrict(schema)
    );
    expect(validateStructuredOutput({ approved: true }, output).valid).toBe(true);
    expect(validateStructuredOutput({ approved: 1 }, output).valid).toBe(false);
  }
  const consumer = { id: 'use', depends_on: ['check'], prompt: 'Read $check.output.no_such_field' };
  const missingField = parse([node(schema), consumer]).error?.error;
  expect(missingField).toContain('no_such_field');
  expect(parse([node('check'), consumer]).error?.error).toBe(missingField);
  const valid = await dryRunWorkflow({
    workflow: first,
    stubs: { check: { approved: true } },
  });
  const twin = await dryRunWorkflow({
    workflow: second,
    stubs: { check: { approved: true } },
  });
  expect(valid.outcome).toBe('completed');
  expect(valid.trace).toEqual(twin.trace);
  for (const workflow of [first, second]) {
    const bad = await dryRunWorkflow({
      workflow,
      stubs: { check: { approved: 1 } },
    });
    expect(bad.outcome).toBe('failed');
  }
});

test('CHECK-17 INTEG-5 invalid schema names and files fail with resource diagnostics', async () => {
  const { discover } = await fixture({
    '.shared/schemas/list.yaml': '- item',
    '.shared/schemas/broken.yaml': 'type: [',
    '.shared/schemas/wrong-ext.yml': JSON.stringify(schema),
    '.shared/schemas/wrong-json.json': JSON.stringify(schema),
    '.shared/schemas/nested/too-deep.yaml': JSON.stringify(schema),
    'bad-path/bad-path.yaml': yaml('bad-path', [node('../other/check')]),
    ...Object.fromEntries(
      ['missing', 'list', 'broken', 'wrong-ext', 'wrong-json', 'too-deep'].map(name => [
        `${name}/${name}.yaml`,
        yaml(name, [node(name)]),
      ])
    ),
  });
  const { errors, workflows } = await discover();
  expect(workflows).toEqual([]);
  const diagnostic = (name: string) =>
    errors.find(error => error.filename === `${name}.yaml`)?.error;
  for (const name of ['missing', 'wrong-ext', 'wrong-json', 'too-deep']) {
    expect(diagnostic(name)).toContain(`.shared/schemas/${name}.yaml`);
  }
  expect(diagnostic('list')).toMatch(/list\.yaml.*mapping/);
  expect(diagnostic('broken')).toMatch(/Invalid YAML.*broken\.yaml.*1:/);
  expect(diagnostic('bad-path')).toMatch(
    /invalid schema name '\.\.\/other\/check'.*\.shared\/schemas'/
  );
});

test('CHECK-18 INTEG-5 unused broken schemas warn once per workflow only in pack discovery', async () => {
  const { discover, pack } = await fixture({
    [schemaPath]: JSON.stringify(schema),
    '.shared/schemas/old.yaml': 'type: [',
    '.shared/schemas/named-broken.yaml': '- x',
    'named/named.yaml': yaml('named', [node('check')]),
    'inline/inline.yaml': yaml('inline', [node(schema)]),
    'broken/broken.yaml': yaml('broken', [node('named-broken')]),
  });
  const result = await discover();
  expect(result.errors).toHaveLength(1);
  expect(result.errors[0]?.error).toContain('named-broken.yaml');
  expect(result.workflows).toHaveLength(2);
  for (const workflow of result.workflows) {
    expect(workflow.parseWarnings).toHaveLength(1);
    expect(workflow.parseWarnings?.[0]).toContain('old.yaml');
  }
  const single = parseWorkflow(
    yaml('single', [node('check')]),
    'single.yaml',
    providerRegistry,
    undefined,
    {
      ...parseContext,
      schemas: await loadPackSchemas(pack),
    }
  );
  expect(single.warnings).toEqual([]);
});

test('CHECK-19 INTEG-5 unreadable schema directories and named files retain path and cause', async () => {
  const { pack, discover } = await fixture({
    [schemaPath]: JSON.stringify(schema),
    'named/named.yaml': yaml('named', [node('check')]),
    'inline/inline.yaml': yaml('inline', [node(schema)]),
  });
  const folder = join(pack, '.shared', 'schemas');
  const cause = Object.assign(new Error('permission denied on schema directory'), {
    code: 'EACCES',
  });
  const readDir = fs.readdir;
  const unavailable = spyOn(fs, 'readdir').mockImplementation((async (path, options) => {
    if (path === folder) throw cause;
    return Reflect.apply(readDir, fs, [path, options]);
  }) as typeof fs.readdir);
  try {
    const { errors, workflows } = await discover();
    expect(workflows).toEqual([]);
    expect(errors).toHaveLength(2);
    for (const error of errors) {
      expect(error).toMatchObject({ errorType: 'read_error', cause });
      expect(error.error).toContain(folder);
      expect(error.error).toContain(cause.message);
    }
  } finally {
    unavailable.mockRestore();
  }
  const readFile = fs.readFile;
  const blocked = spyOn(fs, 'readFile').mockImplementation((async (path, options) => {
    if (path === join(pack, schemaPath))
      throw Object.assign(new Error('permission denied on schema file'), { code: 'EACCES' });
    return readFile(path, options);
  }) as typeof fs.readFile);
  try {
    const { errors, workflows } = await discover();
    expect(workflows.map(entry => entry.workflow.name)).toEqual(['inline']);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.error).toContain(join(pack, schemaPath));
    expect(errors[0]?.error).toContain('permission denied on schema file');
  } finally {
    blocked.mockRestore();
  }
  expect(await loadPackSchemas(join(pack, 'absent'))).toEqual(new Map());
});

test('CHECK-20 INTEG-5 schemas require a packaged workflow', () => {
  const result = parseWorkflow(yaml('legacy', [node('check')]), 'legacy.yaml', providerRegistry);
  expect(result.error?.error).toContain('named schemas need a packaged workflow');
});

test('CHECK-21 INTEG-5 discovery and the resource validator agree on a named schema', async () => {
  const { discover, cwd } = await fixture({
    [schemaPath]: JSON.stringify(schema),
    'named/named.yaml': yaml('named', [node('check')]),
    'inline/inline.yaml': yaml('inline', [node(schema)]),
  });
  const { workflows, errors } = await discover();
  expect(errors).toEqual([]);
  for (const { workflow } of workflows) {
    expect(workflow.nodes[0]?.output_format).toEqual(schema);
    expect(await validateWorkflowResources(workflow, cwd, providerRegistry)).toEqual([]);
  }
});
