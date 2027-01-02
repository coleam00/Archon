import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { providerRegistry } from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { validateWorkflowResources } from './validator';
import { discoverWorkflows } from './workflow-discovery';
import { DEFAULT_WORKFLOW_SOURCE_CONFIG, liveSourceRoots } from './workflow-source';
import { expandWorkflowIncludes } from './include-expander';
import { composedInputs, mapOf, wf } from './include-expander.fixtures';
import { parseWorkflow } from './loader';
import { resolveDeclaredInputs } from './workflow-inputs';
import { readComposedBindings, readComposedMeta } from './compiled-command';
import { inputEnvVars } from './dag/references';
import { commandBodies, makeInputScope } from './test-utils';
import { createDryRunStubScaffold } from './dry-run-test-utils';
import { isIncludeDirective, isLoopGroupNode } from './schemas';
import type { DagNode } from './schemas';

registerBuiltinProviders();
const roots = trackTempRoots();
const inputs = { implementor: { session: true } };
const resume = { id: 'fix', prompt: 'Fix', context: { resume: '$INPUTS.implementor' } };
const source = { id: 'audit', prompt: 'Audit' };
const include = (id: string, target: string, from: unknown, depends_on = ['audit']) => ({
  id,
  include: target,
  depends_on,
  with: { implementor: from },
});
const loop = (id: string, nodes: unknown[], depends_on: string[] = []) => ({
  id,
  depends_on,
  loop: { until_bash: 'true', max_iterations: 2, nodes },
});

function parse(nodes: unknown[], declared: unknown = inputs, configured?: ReadonlySet<string>) {
  return parseWorkflow(
    JSON.stringify({ name: 'block', description: 'Block', inputs: declared, nodes }),
    'block.yaml',
    { configuredEnvNames: configured }
  );
}

test('CHECK-1 declares required and ordinary inputs and rejects conflicting declarations', () => {
  const { workflow, error } = parse([resume], {
    ...inputs,
    mode: { session: false, default: 'fast' },
    base: {},
  });
  expect(error).toBeNull();
  expect(() => resolveDeclaredInputs({}, workflow?.inputs, 'test', 'block')).toThrow(
    "requires input 'implementor'"
  );
  expect(
    resolveDeclaredInputs({ implementor: 'audit', base: 1 }, workflow?.inputs, 'test', 'block')
  ).toEqual({ implementor: 'audit', mode: 'fast', base: 1 });
  for (const [key, value] of Object.entries({
    default: null,
    required: false,
    result_of: 'other',
    at: 'commit',
    history_of: 'other',
    reset_on: 'reset',
  })) {
    expect(
      parse([source], { implementor: { session: true, [key]: value } }).error?.error
    ).toContain(`Session input 'implementor' cannot declare '${key}'`);
  }
});

test('CHECK-2 accepts declared external resume sources and rejects other input names', () => {
  expect(parse([resume, loop('round', [{ ...resume, id: 'loop-fix' }])]).error).toBeNull();
  for (const declarations of [{}, { implementor: { session: false } }]) {
    expect(parse([resume], declarations).error?.error).toContain(
      "input 'implementor', which is not a session input"
    );
  }
});

test('warns about a session input that no node resumes and no include passes on', () => {
  const unused =
    "Workflow 'block': session input 'implementor' is never resumed: no node's context.resume names $INPUTS.implementor and no include passes it on, but every caller must still pass it";
  expect(parse([source]).warnings).toContain(unused);
  for (const nodes of [
    [resume],
    [loop('round', [resume])],
    [include('relay', 'block', '$INPUTS.implementor', [])],
  ]) {
    expect(parse(nodes).warnings).not.toContain(unused);
  }
});

test('CHECK-3 rejects session references in workflow value positions', () => {
  const ref = '$INPUTS.implementor';
  for (const node of [
    { ...source, prompt: ref },
    { ...source, when: `${ref} == 'audit'` },
    { id: 'other', include: 'elsewhere', when: `${ref} == 'audit'` },
    loop('round', [{ id: 'other', include: 'elsewhere', when: `${ref} == 'audit'` }]),
    { id: 'command-array', command: 'check', with: { items: [ref] } },
    {
      id: 'script-array',
      runtime: 'bun',
      script: 'console.log(1)',
      with: { items: [{ value: ref }] },
    },
    {
      id: 'script-typed',
      runtime: 'bun',
      script: 'console.log(1)',
      with: { items: { outputs: 'review', if_unreadable: [ref] } },
    },
    {
      id: 'command-directive',
      command: 'check',
      depends_on: ['audit'],
      with: { items: { from: '$audit.output', if_skipped: [ref] } },
    },
    { id: 'command', command: 'check', with: { val: ref } },
    { id: 'child', workflow: 'elsewhere', with: { items: [ref] } },
    { id: 'code', bash: `echo ${ref}` },
    { id: 'code', runtime: 'bun', script: `console.log('${ref}')` },
  ]) {
    expect(
      parse([source, node.id === source.id ? { ...node, id: 'consumer' } : node]).error?.error
    ).toContain("session input 'implementor'");
  }
  // The message must not point at a position this language refuses.
  expect(parse([{ ...source, prompt: '$INPUTS.implementor' }]).error?.error).toEndWith(
    'a session input cannot be read as a value; pass it only to another session input or to context.resume'
  );
});

test('CHECK-4 rejects session references inside command and loop command files', () => {
  for (const node of [
    { id: 'read', command: 'check' },
    {
      id: 'read',
      loop: { until_bash: 'true', max_iterations: 2, nodes: [{ id: 'step', command: 'check' }] },
    },
  ]) {
    const block = wf('block', [node], { inputs });
    const caller = wf('caller', [source, include('use', 'block', 'audit')]);
    const { errors } = expandWorkflowIncludes(
      mapOf(block, caller),
      commandBodies([['check', 'Read $INPUTS.implementor']])
    );
    expect(errors.find(error => error.filename === 'caller')?.error).toContain(
      "included block 'block' reads session input 'implementor' as a value"
    );
  }
});

test("CHECK-4 a command node's own with: binding shadows a session input of the same name", () => {
  const block = wf(
    'block',
    [source, { id: 'read', command: 'check', depends_on: ['audit'], with: { implementor: 'x' } }],
    { inputs }
  );
  const caller = wf('caller', [source, include('use', 'block', 'audit')]);
  const { workflows, errors } = expandWorkflowIncludes(
    mapOf(block, caller),
    commandBodies([['check', 'Read $INPUTS.implementor']])
  );
  expect(errors).toEqual([]);
  const read = workflows.get('caller')!.nodes.find(node => node.id.endsWith('read'))!;
  expect(readComposedBindings(read)).toEqual({ implementor: 'x' });
});

test('CHECK-5 rejects code input reads before accepting a configured name or pack setting', async () => {
  for (const node of [
    {
      id: 'loop',
      loop: {
        until_bash: 'test -n "$INPUTS_IMPLEMENTOR"',
        max_iterations: 2,
        nodes: [{ id: 'step', prompt: 'Check' }],
      },
    },
    {
      id: 'loopgroup',
      loop: {
        nodes: [source],
        until_bash: 'test -n "$INPUTS_IMPLEMENTOR"',
        max_iterations: 2,
      },
    },
    { id: 'code', bash: 'echo "$INPUTS_IMPLEMENTOR"' },
    { id: 'code', runtime: 'bun', script: 'console.log(process.env.INPUTS_IMPLEMENTOR)' },
    {
      id: 'code',
      runtime: 'bun',
      script: "import { input } from 'archon:script'; console.log(input('implementor'))",
    },
  ]) {
    const result = parse([node], inputs, new Set(['INPUTS_IMPLEMENTOR']));
    expect(result.error?.error).toContain("'implementor' is a session input and cannot be read");
  }
  const { error } = parseWorkflow(
    JSON.stringify({
      name: 'block',
      description: 'Block',
      inputs,
      nodes: [{ id: 'code', bash: 'echo "$INPUTS_IMPLEMENTOR"' }],
    }),
    'block.yaml',
    undefined,
    {
      pack: {
        key: 'pack',
        source: 'project',
        settings: { implementor: { type: 'string', default: 'fallback' } },
      },
      schemas: {
        folder: 'pack/.shared/schemas',
        schemaPath: name => `pack/.shared/schemas/${name}.yaml`,
        entries: new Map(),
      },
    }
  );
  expect(error?.error).toContain("'implementor' is a session input and cannot be read");
});

async function writePack(
  definitions: Record<string, { nodes: unknown[]; inputs?: unknown; returns?: string }>
) {
  const cwd = roots(await mkdtemp(join(tmpdir(), 'archon-session-inputs-')));
  await Promise.all(
    Object.entries(definitions).map(async ([name, definition]) => {
      const directory = join(cwd, '.archon', 'workflows', 'pack', name);
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, `${name}.yaml`),
        JSON.stringify({ name, description: name, ...definition })
      );
    })
  );
  return discoverWorkflows(cwd, {
    loadDefaults: false,
    sourceRoots: {
      ...liveSourceRoots(cwd, DEFAULT_WORKFLOW_SOURCE_CONFIG),
      globalWorkflows: join(cwd, 'no-global'),
    },
  });
}

function shape(nodes: readonly DagNode[]): unknown {
  return nodes.map(node => ({
    id: node.id,
    edges: node.depends_on ?? [],
    context: node.context,
    nested: isLoopGroupNode(node)
      ? shape(node.loop_group.nodes.filter(node => !isIncludeDirective(node)))
      : undefined,
  }));
}

test('CHECK-6 CHECK-14 INTEG-1 discovers the same graph as its hand-inlined twin', async () => {
  const pass = '$INPUTS.implementor';
  const from = (id: string, resume: string, depends_on: string[] = []) => ({
    id,
    prompt: 'Fix',
    context: { resume },
    depends_on,
  });
  const local = { id: 'local', prompt: 'Local' };
  const returned = { id: 'report', prompt: 'Report' };
  const otherSink = { id: 'tail', bash: 'true', depends_on: ['report'] };
  const result = await writePack({
    inner: { inputs, nodes: [resume] },
    outer: { inputs, nodes: [include('nested', 'inner', pass, [])] },
    one: { inputs, nodes: [loop('nest', [include('deep', 'inner', pass, [])])] },
    two: { inputs, nodes: [loop('first', [include('second', 'one', pass, [])])] },
    own: { inputs, nodes: [loop('own-round', [resume])] },
    report: { returns: 'report', nodes: [returned, otherSink] },
    sink: { nodes: [returned] },
    plain: { nodes: [{ id: 'step', bash: 'true' }] },
    baseline: {
      nodes: [
        { id: 'entry', bash: 'true' },
        { id: 'legacy', include: 'plain', depends_on: ['entry'] },
      ],
    },
    caller: {
      nodes: [
        source,
        include('outer', 'outer', 'audit'),
        { id: 'returned', include: 'report' },
        include('second', 'inner', 'returned', ['returned']),
        { id: 'first-sink', include: 'sink' },
        include('third', 'inner', 'first-sink', ['first-sink']),
        loop(
          'round',
          [
            local,
            include('local-use', 'inner', 'local', ['local']),
            include('one', 'one', 'audit', []),
            include('two', 'two', 'audit', []),
            include('own', 'own', 'audit', []),
          ],
          ['audit']
        ),
      ],
    },
    twin: {
      nodes: [
        source,
        from('outer__nested__fix', 'audit', ['audit']),
        { ...returned, id: 'returned__report' },
        { ...otherSink, id: 'returned__tail', depends_on: ['returned__report'] },
        from('second__fix', 'returned__report', ['returned__tail']),
        { ...returned, id: 'first-sink__report' },
        from('third__fix', 'first-sink__report', ['first-sink__report']),
        loop(
          'round',
          [
            local,
            from('local-use__fix', 'local', ['local']),
            loop('one__nest', [from('deep__fix', 'audit')]),
            loop('two__first', [loop('second__nest', [from('deep__fix', 'audit')])]),
            loop('own__own-round', [from('fix', 'audit')]),
          ],
          ['audit']
        ),
      ],
    },
  });
  expect(result.errors).toEqual([]);
  const workflows = new Map(result.workflows.map(({ workflow }) => [workflow.name, workflow]));
  const caller = workflows.get('caller')!;
  expect(shape(caller.nodes)).toEqual(shape(workflows.get('twin')!.nodes));
  expect(shape(workflows.get('baseline')!.nodes)).toEqual([
    { id: 'entry', edges: [] },
    { id: 'legacy__step', edges: ['entry'] },
  ]);
  const noSessionValues = (nodes: readonly DagNode[]): void => {
    for (const node of nodes) {
      expect(Object.hasOwn(composedInputs(node) ?? {}, 'implementor')).toBe(false);
      expect(readComposedMeta(node)?.forwarded ?? []).not.toContain('implementor');
      const env = inputEnvVars(node, {
        workflowRun: { id: 'fixture', user_message: '' },
        inputs: makeInputScope(),
        artifactsDir: '',
        stateDir: '',
        baseBranch: '',
        docsDir: '',
        nodeOutputs: new Map(),
        loopBodyScopes: [],
      });
      expect(env.env.INPUTS_IMPLEMENTOR).toBeUndefined();
      if (isLoopGroupNode(node))
        noSessionValues(node.loop_group.nodes.filter(node => !isIncludeDirective(node)));
    }
  };
  noSessionValues(caller.nodes);
  expect(JSON.stringify(await createDryRunStubScaffold(caller))).not.toContain('implementor');
});

test('a session input across providers meets the one named-resume provider check', async () => {
  const result = await writePack({
    block: { inputs, nodes: [{ ...resume, provider: 'codex' }] },
    caller: { nodes: [{ ...source, provider: 'claude' }, include('use', 'block', 'audit')] },
  });
  expect(result.errors).toEqual([]);
  const caller = result.workflows.find(({ workflow }) => workflow.name === 'caller')!;
  const issues = await validateWorkflowResources(caller.workflow, '/tmp', providerRegistry);
  expect(issues).toContainEqual(
    expect.objectContaining({
      level: 'error',
      nodeId: 'use__fix',
      field: 'context',
      message: expect.stringMatching(/audit.*claude.*codex|audit.*codex.*claude/),
    })
  );
});

test('CHECK-7 rejects invalid, unknown, generated and missing arguments even when unused', () => {
  const block = wf('block', [{ id: 'unused', prompt: 'Unused' }], { inputs });
  const audit = wf('audit-block', [{ id: 'internal', prompt: 'Audit' }]);
  for (const value of [
    3,
    { from: '$audit.output' },
    '$audit.output',
    '$INPUTS.mode',
    'prefix-$INPUTS.mode',
  ]) {
    const caller = wf('caller', [source, include('use', 'block', value)], { inputs: { mode: {} } });
    expect(expandWorkflowIncludes(mapOf(caller, block)).errors[0]?.error).toContain(
      "session input 'implementor' takes a node id, an include id or a session input"
    );
  }
  for (const value of ['none', 'audit__internal', 'local']) {
    const caller = wf('caller', [
      { id: 'audit', include: 'audit-block' },
      loop('round', [{ id: 'local', prompt: 'Local' }]),
      include('use', 'block', value),
    ]);
    const error = expandWorkflowIncludes(mapOf(caller, block, audit)).errors[0]?.error;
    expect(error).toContain("Node 'use'");
    expect(error).toContain(`references '${value}'`);
  }
  const missing = wf('caller', [{ id: 'use', include: 'block' }]);
  expect(expandWorkflowIncludes(mapOf(missing, block)).errors[0]?.error).toContain(
    "requires input 'implementor'"
  );
});

test('CHECK-8 rejects passing a session as an ordinary value or to workflow with', () => {
  const block = wf('block', [source], { inputs: { mode: {} } });
  const caller = wf(
    'caller',
    [{ id: 'use', include: 'block', with: { mode: '$INPUTS.implementor' } }],
    { inputs }
  );
  expect(expandWorkflowIncludes(mapOf(caller, block)).errors[0]?.error).toContain(
    "session input 'implementor' as a value for non-session input 'mode'"
  );
  expect(
    parse([{ id: 'use', workflow: 'block', with: { mode: '$INPUTS.implementor' } }]).error?.error
  ).toContain("session input 'implementor'");
});

test('CHECK-9 validates resolved session producers and ancestry, including loop bodies', () => {
  const block = wf('block', [resume], { inputs });
  const deterministic = wf(
    'deterministic',
    [{ id: 'setup', runtime: 'bun', script: 'export {}' }],
    { returns: 'setup' }
  );
  const relay = wf('relay', [include('inner', 'block', '$INPUTS.implementor', [])], { inputs });
  const scenarios = [
    {
      nodes: [source, include('use', 'block', 'audit', [])],
      error:
        "Node 'use' session input 'implementor' (resumed by 'use__fix') source 'audit' is not an upstream dependency",
    },
    {
      nodes: [{ id: 'audit', bash: 'true' }, include('use', 'block', 'audit')],
      error:
        "Node 'use' session input 'implementor' (resumed by 'use__fix') source 'audit' is not a prompt or command node, or a loop whose one output node is one",
    },
    {
      nodes: [{ id: 'audit', include: 'deterministic' }, include('use', 'block', 'audit')],
      error:
        "Node 'use' session input 'implementor' (resumed by 'use__fix') source 'audit' (include returns 'audit__setup') is not a prompt or command node, or a loop whose one output node is one",
    },
    {
      nodes: [{ id: 'audit', bash: 'true' }, include('use', 'relay', 'audit')],
      error:
        "Node 'use' session input 'implementor' (resumed by 'use__inner__fix') source 'audit' is not a prompt or command node, or a loop whose one output node is one",
    },
    {
      nodes: [source, loop('round', [include('use', 'block', 'audit', [])])],
      error:
        "loop 'round' body: Node 'use' session input 'implementor' (resumed by 'use__fix') source 'audit' is not an upstream dependency of the loop",
    },
  ];
  for (const { nodes, error } of scenarios) {
    const caller = wf('caller', nodes);
    expect(
      expandWorkflowIncludes(mapOf(caller, block, deterministic, relay)).errors[0]?.error
    ).toBe(error);
  }
  const transitive = wf('caller', [
    source,
    { id: 'middle', bash: 'true', depends_on: ['audit'] },
    include('use', 'block', 'audit', ['middle']),
  ]);
  expect(expandWorkflowIncludes(mapOf(transitive, block)).errors).toEqual([]);
});

test('CHECK-13 refuses direct and forwarded fan-out inputs but resolves internal sources per instance', async () => {
  const { expandComposeInstance } = await import(
    './dag/nodes/compose-fan-out/compose-fan-out-expansion'
  );
  const { isComposeFanOutNode } = await import('./schemas');
  const block = wf('block', [resume], { inputs });
  const forwarding = wf('forwarding', [include('nested', 'block', '$INPUTS.implementor', [])], {
    inputs,
  });
  const internal = wf('internal', [source, include('nested', 'block', 'audit')]);
  const parent = (target: string, withArgs: Record<string, string> = {}) =>
    wf('parent', [
      { id: 'items', bash: 'echo "[1,2]"' },
      source,
      {
        id: 'fan',
        include: target,
        depends_on: ['items', 'audit'],
        with: withArgs,
        fan_out: { items: '$items.output', as: 'item', max_parallel: 2 },
      },
    ]);
  for (const target of ['block', 'forwarding']) {
    const error = expandWorkflowIncludes(
      mapOf(parent(target, { implementor: 'audit' }), block, forwarding)
    ).errors[0]?.error;
    expect(error).toContain(
      `Node 'fan': session input 'implementor' of block '${target}' cannot cross a fan-out include`
    );
  }
  const { workflows, errors } = expandWorkflowIncludes(mapOf(parent('internal'), internal, block));
  expect(errors).toEqual([]);
  const fan = workflows.get('parent')!.nodes.find(isComposeFanOutNode)!;
  for (const [idx, item] of [1, 2].entries()) {
    const key = `item-${idx}`;
    const instance = expandComposeInstance(
      fan,
      key,
      { item },
      workflows.get('internal')!,
      new Map(),
      undefined
    );
    expect(instance).toMatchObject({
      nodes: [
        { id: `fan__${key}__audit` },
        { id: `fan__${key}__nested__fix`, context: { resume: `fan__${key}__audit` } },
      ],
    });
  }
});
