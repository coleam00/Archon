import { describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { dryRunWorkflow, useDryRunFiles } from '../dry-run-test-utils';
import { missingInputMessage } from '../output-ref';
import { discoverWorkflows } from '../workflow-discovery';

const { temporaryDirectory } = useDryRunFiles();

type Node = Record<string, unknown>;

/** Loads `subject` beside a `block` it can include or call and the files `name: text` adds. */
async function load(
  nodes: Node[],
  options: { inputs?: object | null; files?: Record<string, string>; admittedRun?: boolean } = {}
) {
  const { inputs = { areas: {} }, files = {}, admittedRun = false } = options;
  const workflow = (name: string, body: object): string =>
    JSON.stringify({ name, description: name, ...body });
  const cwd = temporaryDirectory();
  const all: Record<string, string> = {
    'workflows/subject.yaml': workflow('subject', { ...(inputs && { inputs }), nodes }),
    'workflows/block.yaml': workflow('block', {
      inputs: { v: {} },
      nodes: [{ id: 'b', bash: 'true' }],
    }),
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    const file = join(cwd, '.archon', path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  const { workflows, errors } = await discoverWorkflows(cwd, { loadDefaults: false, admittedRun });
  return {
    cwd,
    workflow: workflows.find(entry => entry.workflow.name === 'subject')?.workflow,
    errors: errors.filter(error => error.workflowName === 'subject'),
    allErrors: errors,
  };
}

const once = { max_iterations: 1 };
const reader = { 'commands/reader.md': 'First line\nRead $INPUTS.nope' };

describe('a name the workflow does not declare', () => {
  const refused: [field: string, nodeId: string, node: Node][] = [
    ['when', 'n', { bash: 'true', when: "$INPUTS.nope == 'x'" }],
    ['when', 'n', { bash: 'true', when: "$INPUTS.areas == '$INPUTS.nope'" }],
    ['prompt', 'n', { prompt: 'Do $INPUTS.nope' }],
    ['fan_out.items', 'n', { workflow: 'block', fan_out: { items: '$INPUTS.nope' } }],
    ['with.v', 'n', { workflow: 'block', with: { v: 'a $INPUTS.nope' } }],
    ['with.v', 'n', { include: 'block', with: { v: '$INPUTS.nope' } }],
    ['when', 'n', { include: 'block', when: "$INPUTS.nope == 'x'" }],
    ['bash', 'n', { bash: 'echo "$INPUTS.nope"' }],
    ['loop.until_bash', 'n', { loop: { ...once, prompt: 'p', until_bash: 'test $INPUTS.nope' } }],
    ['wait.attention', 'n', { wait: { attention: 'Go $INPUTS.nope?', form: 'approval' } }],
    ['command', 'n', { command: 'reader' }],
    ['loop.command', 'n', { loop: { ...once, command: 'reader', until_bash: 'true' } }],
    [
      'prompt',
      'n/body',
      {
        loop_group: {
          ...once,
          until_bash: 'true',
          nodes: [{ id: 'body', prompt: 'Do $INPUTS.nope' }],
        },
      },
    ],
  ];

  test.each(refused)('is refused in %s of %s', async (field, nodeId, node) => {
    const { workflow, errors } = await load([{ id: 'n', ...node }], { files: reader });
    expect(workflow).toBeUndefined();
    expect(errors.flatMap(error => error.problems ?? [])).toEqual([
      { nodeId, field, message: expect.stringContaining('$INPUTS.nope') },
    ]);
  });

  test("is refused in a when: that only the node's own with: binds", async () => {
    const node = { command: 'reader', with: { nope: 'x' }, when: "$INPUTS.nope == 'x'" };
    const { errors } = await load([{ id: 'n', ...node }], { files: reader });
    expect(errors[0]?.problems?.map(problem => problem.field)).toEqual(['when']);
  });

  test('makes an includer say that the workflow failed to load', async () => {
    const host = { name: 'host', description: 'h', nodes: [{ id: 'i', include: 'subject' }] };
    const { allErrors } = await load([{ id: 'n', command: 'reader' }], {
      files: { ...reader, 'workflows/host.yaml': JSON.stringify(host) },
    });
    expect(allErrors.find(error => error.workflowName === 'host')?.error).toContain(
      'failed to load from subject.yaml'
    );
  });

  test('in a run already admitted, loads and fails the node', async () => {
    const { cwd, workflow } = await load([{ id: 'n', prompt: 'Do $INPUTS.nope' }], {
      admittedRun: true,
    });
    const result = await dryRunWorkflow({ workflow: workflow!, cwd, stubs: { n: 'x' } });
    expect(result.trace[0]).toMatchObject({ nodeId: 'n', state: 'failed' });
  });
});

// Older versions dropped an input declared with nothing after its name, so a run may have been
// admitted with what that declaration now conflicts with.
describe('beside an input declared with nothing after its name', () => {
  const block = {
    name: 'block',
    description: 'b',
    inputs: { areas: null },
    nodes: [{ id: 'b', prompt: 'Do $INPUTS.other' }],
  };
  const conflicts: [string, Node, Parameters<typeof load>[1]][] = [
    ['an input with the same env key', { bash: 'true' }, { inputs: { 'a-b': {}, a_b: null } }],
    ['an undeclared INPUTS_* read', { bash: 'echo "$INPUTS_OTHER"' }, { inputs: { areas: null } }],
    [
      'an undeclared with: name',
      { include: 'block', with: { other: 'v' } },
      { files: { 'workflows/block.yaml': JSON.stringify(block) } },
    ],
  ];
  test.each(conflicts)('%s is refused, except in a run already admitted', async (...row) => {
    const [, node, options] = row;
    const fresh = await load([{ id: 'n', ...node }], options);
    expect(fresh.workflow).toBeUndefined();

    const admitted = await load([{ id: 'n', ...node }], { ...options, admittedRun: true });
    expect(admitted.errors).toEqual([]);
    expect(admitted.workflow).toBeDefined();
    if ('include' in node)
      expect(admitted.workflow?.nodes).toEqual([
        expect.objectContaining({ source: { kind: 'inline', prompt: 'Do v' } }),
      ]);
  });
});

describe('a name that loads', () => {
  const accepted: [string, Node, Parameters<typeof load>[1]][] = [
    ['any name without inputs:', { prompt: 'Do $INPUTS.nope' }, { inputs: null }],
    ["a command file's name that the node binds", { command: 'reader', with: { nope: 'x' } }, {}],
    ['a shell comment', { bash: 'true # $INPUTS.nope' }, {}],
  ];
  test.each(accepted)('%s', async (_, node, options) => {
    const { workflow, errors } = await load([{ id: 'n', ...node }], { files: reader, ...options });
    expect(errors).toEqual([]);
    expect(workflow).toBeDefined();
  });

  test('a setting of the pack', async () => {
    const text = JSON.stringify({
      name: 'packed',
      description: 'p',
      inputs: { areas: {} },
      nodes: [{ id: 'n', prompt: '$INPUTS.severity' }],
    });
    const { allErrors } = await load([{ id: 'n', bash: 'true' }], {
      files: {
        'workflows/p/.pack/pack.yaml': 'inputs:\n  severity: { default: medium }\n',
        'workflows/p/packed/packed.yaml': text,
      },
    });
    expect(allErrors).toEqual([]);
  });
});

test('a declared input without a value fails the node with one message everywhere', async () => {
  const message = missingInputMessage('areas', { names: ['areas'], open: false }, []);
  for (const node of [
    { bash: 'true', when: "$INPUTS.areas == 'x'" },
    { workflow: 'block', fan_out: { items: '$INPUTS.areas' } },
    { prompt: 'Do $INPUTS.areas' },
  ]) {
    const { cwd, workflow } = await load([{ id: 'n', ...node }]);
    const result = await dryRunWorkflow({ workflow: workflow!, cwd, stubs: { n: 'x' } });
    expect(result.trace[0]).toMatchObject({
      state: 'failed',
      reason: expect.stringContaining(message),
    });
  }
});
