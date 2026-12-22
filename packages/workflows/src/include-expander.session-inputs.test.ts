import { expect, test } from 'bun:test';
import { expandWorkflowIncludes } from './include-expander';
import { mapOf, wf } from './include-expander.fixtures';
import { parseWorkflow } from './loader';
import { resolveDeclaredInputs } from './workflow-inputs';
import { readComposedBindings } from './compiled-command';
import { commandBodies } from './test-utils';

const inputs = { implementor: { session: true } };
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
  loop_group: { until_bash: 'true', max_iterations: 2, nodes },
});

function parse(nodes: unknown[], declared: unknown = inputs, configured?: ReadonlySet<string>) {
  return parseWorkflow(
    JSON.stringify({ name: 'block', description: 'Block', inputs: declared, nodes }),
    'block.yaml',
    configured
  );
}

test('CHECK-1 declares required and ordinary inputs and rejects conflicting declarations', () => {
  const { workflow, error } = parse([source], {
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
    'a session input cannot be read as a value; pass it only to another session input'
  );
});

test('CHECK-4 rejects session references inside command and loop command files', () => {
  for (const node of [
    { id: 'read', command: 'check' },
    { id: 'read', loop: { command: 'check', until_bash: 'true', max_iterations: 2 } },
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
      loop: { prompt: 'Check', until_bash: 'test -n "$INPUTS_IMPLEMENTOR"', max_iterations: 2 },
    },
    {
      id: 'loopgroup',
      loop_group: {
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
