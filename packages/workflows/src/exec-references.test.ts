import { describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { dryRunWorkflow, useDryRunFiles } from './dry-run-test-utils';
import { discoverWorkflows } from './workflow-discovery';

const { temporaryDirectory } = useDryRunFiles();

/** Spaces that collapse, a glob and a command: anything but exact delivery changes it. */
const VALUE = 'a   b * $(echo PWN) "q" \'s\' \\';

type Node = Record<string, unknown>;

/** A project with `block`, the same nodes included as `host`, and any other files. */
function project(nodes: Node[], options: { inputs?: unknown; files?: Record<string, string> }) {
  const cwd = temporaryDirectory();
  const { inputs = { v: { default: VALUE } }, files = {} } = options;
  const workflow = (name: string, body: object) =>
    JSON.stringify({ name, description: name, ...body });
  const all: Record<string, string> = {
    'workflows/block.yaml': workflow('block', { inputs, nodes }),
    'workflows/host.yaml': workflow('host', { nodes: [{ id: 'inc', include: 'block' }] }),
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    const file = join(cwd, '.archon', path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  return cwd;
}

async function load(cwd: string, admittedRun = false) {
  const { workflows, errors } = await discoverWorkflows(cwd, { loadDefaults: false, admittedRun });
  return {
    workflow: (name: string) => {
      const found = workflows.find(entry => entry.workflow.name === name)?.workflow;
      if (found === undefined) throw new Error(errors.map(error => error.error).join('\n'));
      return found;
    },
    errorOf: (name: string) => errors.find(error => error.filename === `${name}.yaml`)?.error,
  };
}

async function run(cwd: string, name: string, stubs: Record<string, string> = {}) {
  const { workflow } = await load(cwd);
  return dryRunWorkflow({ workflow: workflow(name), cwd, execCode: true, stubs });
}

describe('$INPUTS.<name> in bash', () => {
  test.each(['block', 'host'])('gives the exact value when %s runs', async name => {
    const cwd = project(
      [
        {
          id: 'p',
          bash: [
            `printf '[%s]\\n' $INPUTS.v "$INPUTS.v" "$(printf '%s' "$INPUTS.v")"`,
            'cat <<EOF',
            '[$INPUTS.v]',
            'EOF',
          ].join('\n'),
        },
      ],
      {}
    );
    const result = await run(cwd, name);
    expect(result.trace[0]?.output).toBe(Array(4).fill(`[${VALUE}]`).join('\n'));
    // The value travels in the environment only (#2115).
    expect(result.trace[0]?.resolvedText).not.toContain('PWN');
  });

  test.each(['block', 'host'])('reaches both until_bash fields when %s runs', async name => {
    const until_bash = 'test $INPUTS.v = "$INPUTS_V" && test "$INPUTS.v" = "$INPUTS_V"';
    const body = [{ id: 'b', bash: 'echo x' }];
    const cwd = project(
      [
        { id: 'l', loop: { prompt: 'go', max_iterations: 1, until_bash } },
        { id: 'g', loop_group: { max_iterations: 1, until_bash, nodes: body } },
      ],
      {}
    );
    const result = await run(cwd, name, { l: 'x', inc__l: 'x' });
    expect(result.outcome).toBe('completed');
  });

  test("a deeper block keeps its own input, which its includer's includer does not know", async () => {
    const nested = (name: string, body: object) =>
      JSON.stringify({ name, description: name, ...body });
    const body = [{ id: 'b', bash: 'echo "$INPUTS.inner"' }];
    const cwd = project([{ id: 'deep', include: 'inner', with: { inner: 'from $INPUTS.v' } }], {
      files: {
        'workflows/inner.yaml': nested('inner', {
          inputs: { inner: { required: true } },
          nodes: [
            { id: 'p', bash: 'echo "$INPUTS.inner"' },
            { id: 'g', loop_group: { max_iterations: 1, until_bash: 'true', nodes: body } },
          ],
        }),
      },
      inputs: { v: { default: 'block' } },
    });
    const result = await run(cwd, 'host');
    expect(result.outcome).toBe('completed');
    expect(result.trace.find(entry => entry.nodeId === 'inc__deep__p')?.output).toBe('from block');
  });

  test('a declared input with no value fails the node', async () => {
    const cwd = project([{ id: 'p', bash: 'echo "$INPUTS.v"' }], { inputs: { v: {} } });
    const result = await run(cwd, 'block');
    expect(result.trace[0]).toMatchObject({
      state: 'failed',
      reason: expect.stringContaining("Node 'p' (bash line 1): Input '$INPUTS.v' is declared"),
    });
  });

  test("another node's output that holds the text is not a reference", async () => {
    const cwd = project(
      [
        { id: 'a', bash: "printf '%s' '$INPUTS'.x" },
        { id: 'p', depends_on: ['a'], bash: 'x=$a.output; echo "$x"' },
      ],
      {}
    );
    const result = await run(cwd, 'block');
    expect(result.trace[1]).toMatchObject({ state: 'completed', output: '$INPUTS.x' });
  });
});

describe('a reference where it cannot get its value', () => {
  const loop = { prompt: 'go', max_iterations: 1 };
  const nodes = [{ id: 'b', bash: 'echo x' }];
  const quoted = "test '$INPUTS.v' = x";
  const outside = 'Read it as "$INPUTS_V" outside them.';
  const cases: [string, Node, string, string][] = [
    [
      'a bun script',
      { runtime: 'bun', script: 'let a = 1;\nconsole.log("$INPUTS.v")' },
      'script line 2',
      "Read it with input('v') from 'archon:script'.",
    ],
    [
      'a Python script',
      { runtime: 'uv', script: 'print("$INPUTS.v")' },
      'script line 1',
      "Read it with os.environ['INPUTS_V'].",
    ],
    [
      'a script file',
      { runtime: 'bun', script: 'reader' },
      'reader.ts line 1',
      "Read it with input('v') from 'archon:script'.",
    ],
    ['single quotes', { bash: quoted }, 'bash line 1', outside],
    ['a quoted heredoc', { bash: "cat <<'E'\n$INPUTS.v\nE" }, 'bash line 2', outside],
    [
      'loop.until_bash',
      { loop: { ...loop, until_bash: quoted } },
      'loop.until_bash line 1',
      outside,
    ],
    [
      'loop_group.until_bash',
      { loop_group: { max_iterations: 1, until_bash: quoted, nodes } },
      'loop_group.until_bash line 1',
      outside,
    ],
  ];
  const files = { 'scripts/reader.ts': 'console.log("$INPUTS.v");\n' };

  test.each(cases)('%s does not load, directly or included', async (_, node, where, fix) => {
    const { errorOf } = await load(project([{ id: 'p', ...node }], { files }));
    for (const name of ['block', 'host']) {
      expect(errorOf(name)).toContain("Node 'p' (");
      expect(errorOf(name)).toContain(`${where}) uses '$INPUTS.v'`);
      expect(errorOf(name)).toContain(fix);
    }
  });

  test.each<[string, Node, string]>([
    ['single quotes', { bash: "echo ok\ncat '$DOCS_DIR/x'" }, 'bash line 2'],
    ['a quoted heredoc', { bash: "cat <<'E'\n$DOCS_DIR\nE" }, 'bash line 2'],
    [
      'until_bash',
      { loop_group: { max_iterations: 1, until_bash: "test -f '$DOCS_DIR/x'", nodes } },
      'loop_group.until_bash line 1',
    ],
  ])('an engine variable in %s does not load', async (_, node, where) => {
    const { errorOf } = await load(project([{ id: 'p', ...node }], {}));
    expect(errorOf('block')).toContain(`Node 'p' (${where}) uses '$DOCS_DIR'`);
  });

  test('a later shell reads an engine variable written with braces', async () => {
    const cwd = project([{ id: 'p', bash: 'bash -c \'echo "${WORKFLOW_ID}"\'' }], {});
    const result = await run(cwd, 'block');
    expect(result.trace[0]).toMatchObject({ state: 'completed', output: 'dry-run' });
  });

  test('a run admitted before the refusal loads, and the node fails before it starts', async () => {
    const cwd = project([{ id: 'p', runtime: 'bun', script: 'console.log("$INPUTS.v")' }], {});
    const { workflow } = await load(cwd, true);
    for (const name of ['block', 'host']) {
      const result = await dryRunWorkflow({
        workflow: workflow(name),
        cwd,
        execCode: true,
        stubs: {},
      });
      expect(result.trace[0]).toMatchObject({
        state: 'failed',
        reason: expect.stringContaining("uses '$INPUTS.v' in a script"),
      });
    }
  });
});
