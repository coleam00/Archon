// @archon-test-isolated
import {
  discoverFiles,
  expectRejected,
  inlinePrompt,
  mockLogger,
  nodeWith,
  parseError,
  parseWorkflow,
  parseWorkflowYaml,
  useTempWorkflowRoot,
  writeWorkflowFile,
} from './loader/test-utils';
import { describe, it, expect } from 'bun:test';
import { mkdir, writeFile } from 'fs/promises';
import { join } from 'path';
import { discoverWorkflowsWithConfig } from './workflow-discovery';
import { isAgentNode, isExecNode, isHaltNode, isLoopNode, type DagNode } from './schemas';
import { WORKFLOW_NAME_RULE } from './command-validation';

/** A workflow named `name` whose `nodes:` list is the given YAML lines. */
const withNodes = (nodes: string, name = 'test'): string =>
  `name: ${name}\ndescription: test\nnodes:\n${nodes}`;

/** The parsed nodes of a workflow that must load. */
const parsedNodes = (yaml: string): DagNode[] =>
  parseWorkflowYaml(yaml).workflow.nodes as DagNode[];

describe('workflow YAML line endings', () => {
  it.each(['"', "'"])('folds multiline %s-quoted prompts identically for LF and CRLF', quote => {
    const lf = `name: line-endings
description: Quoted multiline scalar
nodes:
  - id: read
    prompt: ${quote}first line
      second line${quote}
`;
    const { workflow: lfWorkflow } = parseWorkflowYaml(lf);
    const { workflow: crlfWorkflow } = parseWorkflowYaml(lf.replaceAll('\n', '\r\n'));

    expect(inlinePrompt(lfWorkflow.nodes[0])).toBe('first line second line');
    expect(crlfWorkflow).toEqual(lfWorkflow);
  });
});

describe('parseWorkflow', () => {
  it('reports a YAML syntax error with its file, line, column and source line', () => {
    const yaml =
      'name: repro\ndescription: a stray: colon here\nnodes:\n  - id: a\n    bash: echo hi\n';
    const { error } = parseWorkflow(yaml, 'repro.yaml');
    expect(error?.errorType).toBe('parse_error');
    expect(error?.error).toStartWith('repro.yaml:2:14: YAML syntax error: ');
    expect(error?.error.split('\n').slice(1)).toEqual([
      '  description: a stray: colon here',
      `  ${' '.repeat(13)}^`,
    ]);
  });

  // The removed pause fields are refused, never loaded as something else, and the error
  // names the replacement.
  it.each(['true', 'false'])('refuses workflow-level interactive: %s', value => {
    expectRejected(
      `name: test\ndescription: test\ninteractive: ${value}\nnodes:\n  - id: n\n    prompt: p\n`,
      ["workflow-level 'interactive:' was removed in 0.20", "'wait: { attention"]
    );
  });

  it('refuses an approval: node, naming the attention wait and the cancel: node', () => {
    expectRejected(withNodes('  - id: review\n    approval:\n      message: Ship it?\n'), [
      "Node 'review'",
      'approval',
      'was removed in 0.20',
      "'wait: { attention: <message>, form: approval }'",
      "'cancel:' node",
    ]);
  });

  // A runnable node keeps no removed key: `bash:` beside `approval:` must not load as exec.
  it.each([
    ['approval', '    approval:\n      message: Ship it?\n'],
    ['interactive', '    interactive: true\n'],
  ])('refuses %s on a node that also runs bash', (key, extra) => {
    expectRejected(withNodes(`  - id: review\n    bash: echo hi\n${extra}`), [
      "Node 'review'",
      key,
      'was removed in 0.20',
      "'wait: { attention: <message>, form: approval }'",
    ]);
  });

  const loopBodies = [
    ['loop', '    loop:\n      prompt: Work\n      until_bash: "true"\n      max_iterations: 2\n'],
    [
      'loop_group',
      '    loop_group:\n      until_bash: "true"\n      max_iterations: 2\n      nodes:\n        - id: work\n          prompt: Work\n',
    ],
  ] as const;
  it.each(
    loopBodies.flatMap(([owner, body]) =>
      [
        ['interactive', 'true'],
        ['gate_message', 'Feedback?'],
        ['signal_completes', 'true'],
      ].map(([field, value]) => [owner, field, body, value] as const)
    )
  )(
    'refuses %s.%s, naming a loop_group that ends in an attention wait',
    (_, field, body, value) => {
      expectRejected(withNodes(`  - id: iterate\n${body}      ${field}: ${value}\n`), [
        "Node 'iterate'",
        field,
        'was removed in 0.20',
        "'wait: { attention: <message>, form: approval }'",
      ]);
    }
  );

  it('names every removed loop field once and states the replacement once', () => {
    const error = parseError(
      withNodes(
        `  - id: iterate\n${loopBodies[0][1]}      interactive: true\n      gate_message: Feedback?\n`
      )
    );
    expect(error).toContain(
      "Node 'iterate': 'loop.interactive' and 'loop.gate_message' were removed in 0.20"
    );
    expect(error.split("'$LOOP_PREV.<id>.output.text'").length - 1).toBe(1);
  });

  // The loader and the HTTP routes share `isValidWorkflowName`: a name the routes refuse does not load.
  it.each(['v1..2', '.hidden', 'a/b/c', 'a\\b'])('refuses the unaddressable name %s', name => {
    const result = parseWorkflow(
      withNodes('  - id: n\n    prompt: p\n', JSON.stringify(name)),
      'bad.yaml'
    );
    expect(result.workflow).toBeNull();
    expect(result.error).toEqual({
      filename: 'bad.yaml',
      workflowName: name,
      error: `Invalid workflow name '${name}': ${WORKFLOW_NAME_RULE}`,
      publicError: `Invalid workflow name '${name}': ${WORKFLOW_NAME_RULE}`,
      errorType: 'validation_error',
    });
  });

  it.each(['review', 'triage/review'])('loads the addressable name %s', name => {
    expect(parseWorkflowYaml(withNodes('  - id: n\n    prompt: p\n', name)).workflow.name).toBe(
      name
    );
  });

  it('should parse valid DAG workflow YAML', () => {
    const { workflow } = parseWorkflowYaml(`name: test-workflow
description: A test workflow
provider: claude
nodes:
  - id: plan
    command: plan
  - id: implement
    command: implement
    depends_on: [plan]
`);

    expect(workflow.name).toBe('test-workflow');
    expect(workflow.description).toBe('A test workflow');
    expect(workflow.provider).toBe('claude');
    expect(workflow.nodes).toHaveLength(2);
    expect(workflow.nodes[0].id).toBe('plan');
    expect(workflow.nodes[1].id).toBe('implement');
  });

  // A list, a null that could read as absent, and a falsy value beside nodes.
  it.each([
    ['[one]', true],
    ['null', false],
    ['false', true],
  ] as const)(
    'rejects steps: %s with nodes present: %s and provides migration guidance',
    (steps, hasNodes) => {
      const result = parseWorkflow(
        `name: legacy-workflow
description: Uses deprecated steps format
steps: ${steps}
${hasNodes ? 'nodes:\n  - id: work\n    prompt: work\n' : ''}`,
        'legacy.yaml'
      );
      expect(result.workflow).toBeNull();
      expect(result.error?.errorType).toBe('validation_error');
      expect(result.error?.error).toContain('steps:');
      expect(result.error?.error).toContain('has been removed');
      expect(result.error?.error).toContain('nodes:');
      expect(result.error?.error).toContain('https://archon.diy/reference/workflow-language/');
      expect(result.error?.error).not.toContain('docs/sequential-dag-migration-guide.md');
      expect(result.error?.error).not.toContain('claude');
    }
  );

  // Whether the provider is installed is the validator's warning and the run's refusal,
  // so a workflow can be saved before its provider is installed.
  it.each([
    ['on the workflow', 'provider: retired\nnodes:\n  - id: test\n    prompt: p\n'],
    ['on a node', 'nodes:\n  - id: test\n    prompt: p\n    provider: retired\n'],
  ])('loads a provider that is not installed %s', (_, body) => {
    const result = parseWorkflow(`name: uninstalled\ndescription: d\n${body}`, 'uninstalled.yaml');
    expect(result.error).toBeNull();
    expect(result.workflow).not.toBeNull();
  });

  it.each([
    ['', 'thinking: enabled\n', '    prompt: p\n'],
    [' on a node', '', '    prompt: p\n    thinking: adaptive\n'],
  ])('should reject retired thinking config%s and name effort', (_, workflowLevel, node) => {
    const result = parseWorkflow(
      `name: retired-thinking\ndescription: retired option\n${workflowLevel}nodes:\n  - id: only\n${node}`,
      'retired.yaml'
    );
    expect(result.workflow).toBeNull();
    expect(result.error?.errorType).toBe('validation_error');
    expect(result.error?.error).toContain('effort:');
  });

  it('should reject retired modelReasoningEffort and name effort', () => {
    const result = parseWorkflow(
      'name: retired-effort\ndescription: retired option\nmodelReasoningEffort: high\nnodes:\n  - id: only\n    prompt: p\n',
      'retired.yaml'
    );
    expect(result.workflow).toBeNull();
    expect(result.error?.errorType).toBe('validation_error');
    expect(result.error?.error).toContain(
      "'modelReasoningEffort:' has been removed; use 'effort:' instead"
    );
  });

  it.each([
    [
      'a loop',
      'loop:\n      prompt: p\n      until: DONE\n      max_iterations: 2\n',
      ["'loop.until_bash'", "'loop.until_field'"],
    ],
    [
      'a loop_group',
      'loop_group:\n      until: DONE\n      max_iterations: 2\n      nodes:\n        - id: body\n          bash: echo\n',
      ["'loop_group.until_bash'"],
    ],
    [
      'a loop inside a loop_group body',
      'loop_group:\n      until_bash: "true"\n      max_iterations: 2\n      nodes:\n        - id: body\n          loop:\n            prompt: p\n            until: DONE\n            until_bash: "true"\n            max_iterations: 2\n',
      ["'loop.until_bash'"],
    ],
  ])('should reject the removed prose until on %s and name the replacement', (_, body, named) => {
    const result = parseWorkflow(
      `name: retired-until\ndescription: retired option\nnodes:\n  - id: only\n    ${body}`,
      'retired.yaml'
    );
    expect(result.workflow).toBeNull();
    expect(result.error?.error).toContain('the prose completion signal has been removed');
    for (const text of named) expect(result.error?.error).toContain(text);
  });

  it('should reject retired evidence_policy and name the replacement', () => {
    const result = parseWorkflow(
      'name: retired-evidence\ndescription: retired option\nevidence_policy:\n  required: true\nnodes:\n  - id: only\n    prompt: p\n',
      'retired.yaml'
    );
    expect(result.workflow).toBeNull();
    expect(result.error?.errorType).toBe('validation_error');
    expect(result.error?.error).toContain("'evidence_policy:' has been removed");
    expect(result.error?.error).toContain('bash:');
  });

  // Node-level declaration (#2771): the engine-enforced tree-integrity assertion.
  it("rejects 'mutates_checkout' on an include node, naming workflow level and workflow:", () => {
    // The one launch-only option the schema cannot see — it is workflow-level, so Zod
    // strips it before superRefine runs (#1764 Task 8).
    const error = parseError(
      withNodes('  - id: sub\n    include: mc-block\n    mutates_checkout: false\n', 'mc-parent')
    );
    expect(error).toContain("'mutates_checkout' is not supported on an include node");
    expect(error).toContain("'workflow:' node");
  });

  it("rejects a node-level 'mutates_checkout' on a composed fan-out", () => {
    const error = parseError(
      withNodes(
        `  - id: items\n    bash: 'echo ["a"]'\n  - id: fan\n    include: mc-fan-block\n    depends_on: [items]\n    mutates_checkout: false\n    fan_out:\n      items: "$items.output"\n      as: item\n`,
        'mc-fan-parent'
      )
    );
    expect(error).toContain('share its checkout');
    expect(error).toContain('fan_out.max_parallel: 1');
  });
});

describe('command name validation (Issue #129)', () => {
  it.each(['../../../etc/passwd', '.hidden'])('should reject a DAG command named %s', name => {
    expect(parseError(withNodes(`  - id: bad\n    command: ${name}\n`))).toContain(
      `invalid command name "${name}"`
    );
  });
});

describe('edge cases', () => {
  it.each([
    ['missing nodes field', 'name: no-nodes\ndescription: Missing nodes\n', "'nodes:'"],
    [
      'null description',
      'name: null-test\ndescription: ~\nnodes:\n  - id: test\n    command: test\n',
      "'description'",
    ],
  ])('should reject a workflow with a %s', (_, yaml, message) => {
    expect(parseError(yaml)).toContain(message);
  });
});

describe('bash node parsing', () => {
  /** The debug lines a parse logged for AI-only fields a node kind ignores. */
  const ignoredFieldLogs = () =>
    mockLogger.debug.mock.calls.filter(
      call => typeof call[1] === 'string' && call[1].includes('ai_fields_ignored')
    );

  it.each<[string, string, RegExp]>([
    [
      'bash + command combination',
      '    bash: "echo hi"\n    command: my-cmd',
      /mutually exclusive/i,
    ],
    ['invalid timeout (negative)', '    bash: "echo hi"\n    timeout: -1', /timeout.*positive/i],
    // zod v4's base `z.number()` rejects Infinity before the custom finite/positive
    // refinement runs, so the message is the base "expected number" form; either is fine.
    [
      'invalid idle_timeout (Infinity)',
      '    prompt: "do something"\n    idle_timeout: .inf',
      /idle_timeout.*(finite.*positive|expected number)/i,
    ],
  ])('should reject %s', (_, fields, message) => {
    expect(parseError(withNodes(`  - id: bad\n${fields}\n`))).toMatch(message);
  });

  it.each<[string, string, number, (node: DagNode) => boolean]>([
    ['command', '    command: my-cmd', 1800000, isAgentNode],
    ['prompt', '    prompt: "do something slow"', 600000, isAgentNode],
    ['bash', '    bash: "sleep 100"', 900000, isExecNode],
  ])('should parse idle_timeout on a %s node', (_, source, idleTimeout, isKind) => {
    const node = parsedNodes(
      withNodes(`  - id: long-running\n${source}\n    idle_timeout: ${idleTimeout}\n`)
    )[0];
    expect(isKind(node)).toBe(true);
    expect(node.idle_timeout).toBe(idleTimeout);
  });

  it('reports an ignored AI field to the author, not only to the log (#3324)', () => {
    // The defect this closes: the drop was announced by a pino line alone, which
    // neither `archon validate workflows` nor `archon workflow list` renders — both
    // read parseWarnings. A field the engine drops has to appear in that list.
    mockLogger.debug.mockClear();
    const { warnings } = parseWorkflowYaml(`
name: loop-ignored-fields
description: Loop declaring fields the engine drops
nodes:
  - id: work
    mcp: ./mcp.json
    skills: [code-review]
    loop:
      prompt: "Do something"
      until_bash: "true"
      max_iterations: 3
`);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Node 'work'");
    expect(warnings[0]).toContain("'mcp'");
    expect(warnings[0]).toContain("'skills'");
    expect(warnings[0]).toContain('ignored at run time');

    // The structured log line keeps its payload and now carries the same prose.
    const aiFieldWarnings = ignoredFieldLogs();
    expect(aiFieldWarnings).toHaveLength(1);
    const logged = aiFieldWarnings[0][0] as { fields: string[]; warning: string };
    expect(logged.fields).toEqual(['mcp', 'skills']);
    expect(logged.warning).toBe(warnings[0]);
  });

  describe('through include expansion', () => {
    const root = useTempWorkflowRoot();

    it("warns, operator-visibly, that an include's denied_tools is dropped rather than enforced", async () => {
      // The real bug behind #3196: a caller sandboxing a block it did not write got no
      // signal that its restriction never attached. A log line only an operator tailing
      // server output can see is not enough; this must land in `parseWarnings`, the
      // channel the workflow's actual author reads via `/api/workflows` and `/workflow
      // list` (#2213).
      mockLogger.debug.mockClear();
      const result = await discoverFiles(root(), {
        'block.yaml': `
name: block
description: An included building block
nodes:
  - id: build
    prompt: "do the work"
`,
        'include-denied-tools.yaml': `
name: include-denied-tools
description: A caller trying to sandbox a block it did not write
nodes:
  - id: use
    include: block
    denied_tools: ["Bash(rm:*)"]
`,
      });
      expect(result.errors).toHaveLength(0);

      const parent = result.workflows.find(w => w.workflow.name === 'include-denied-tools');
      const pw = parent?.parseWarnings ?? [];
      expect(pw).toHaveLength(1);
      expect(pw[0]).toContain("Node 'use'");
      expect(pw[0]).toContain("'denied_tools'");
      expect(pw[0]).toContain('an include attaches a sub-graph and does not reconfigure it');

      // The included block's own node is unrestricted: the caller's denial never applied.
      const expandedNode = (parent?.workflow.nodes as DagNode[]).find(n => n.id === 'use__build');
      expect(expandedNode).toBeDefined();
      expect(expandedNode?.denied_tools).toBeUndefined();

      const aiFieldWarnings = ignoredFieldLogs();
      expect(aiFieldWarnings).toHaveLength(1);
      expect(aiFieldWarnings[0][0]).toMatchObject({ fields: ['denied_tools'], warning: pw[0] });
    });
  });
});

describe('retry config parsing', () => {
  it.each<[string, string, DagNode['retry'], (node: DagNode) => boolean]>([
    [
      'command',
      '    command: sync-cmd\n    retry:\n      max_attempts: 2',
      { max_attempts: 2 },
      isAgentNode,
    ],
    [
      'bash',
      '    bash: "npm run deploy"\n    retry:\n      max_attempts: 1\n      delay_ms: 2000\n      on_error: all',
      { max_attempts: 1, delay_ms: 2000, on_error: 'all' },
      isExecNode,
    ],
    [
      'prompt',
      '    prompt: "Summarise the changes"\n    retry:\n      max_attempts: 2\n      delay_ms: 4000\n      on_error: transient',
      { max_attempts: 2, delay_ms: 4000, on_error: 'transient' },
      isAgentNode,
    ],
    [
      'prompt with on_error: schema_unmet',
      '    prompt: "Check the change"\n    retry:\n      max_attempts: 1\n      on_error: schema_unmet',
      { max_attempts: 1, on_error: 'schema_unmet' },
      isAgentNode,
    ],
  ])('should parse retry config on a DAG %s node', (_, fields, retry, isKind) => {
    const node = parsedNodes(withNodes(`  - id: n\n${fields}\n`))[0];
    expect(isKind(node)).toBe(true);
    expect(node.retry).toEqual(retry);
  });

  it.each<[string, string, RegExp]>([
    // zod v4 reports a missing required field as "expected number, received undefined"
    // (v3 said "Required"); the field path is the stable part.
    ['missing max_attempts', 'delay_ms: 5000', /max_attempts.*(required|expected number)/i],
    ['max_attempts out of range', 'max_attempts: 10', /max_attempts.*between 1 and 5/i],
    [
      'an invalid on_error value',
      'max_attempts: 2\n      on_error: always',
      /on_error.*transient.*all/i,
    ],
    ['delay_ms out of range', 'max_attempts: 2\n      delay_ms: 100', /delay_ms.*1000.*60000/i],
  ])('should reject retry with %s', (_, retry, message) => {
    expect(
      parseError(withNodes(`  - id: my-cmd\n    command: my-cmd\n    retry:\n      ${retry}\n`))
    ).toMatch(message);
  });
});

describe('loop node parsing', () => {
  /** The single node of a workflow that must load, asserted to be a loop node. */
  const loopNode = (yaml: string) => {
    const node = parsedNodes(yaml)[0];
    if (!isLoopNode(node)) throw new Error('expected a loop node');
    return node;
  };

  it('should parse a valid loop node with all fields', () => {
    const node0 = loopNode(`
name: loop-test
description: Test loop node
nodes:
  - id: my-loop
    loop:
      prompt: "Do one task."
      max_iterations: 10
      fresh_context: true
      until_bash: "test -f done.txt"
    idle_timeout: 300000
`);
    expect(node0.loop.prompt).toContain('Do one task');
    expect(node0.loop.max_iterations).toBe(10);
    expect(node0.loop.fresh_context).toBe(true);
    expect(node0.loop.until_bash).toBe('test -f done.txt');
    expect(node0.idle_timeout).toBe(300000);
  });

  // loop.command is an alternative to loop.prompt that loads the iteration prompt
  // from a command file. The loader only enforces the "exactly one" rule and the
  // command-name safety rule; file resolution is validator-level and is covered
  // separately in validator.test.ts.
  it('should trim surrounding whitespace from loop.command so resolution sees the normalized name', () => {
    // Parsing NORMALIZES the command name (schema-level trim) rather than
    // rejecting it: a quoted YAML value like `" my-loop-cmd "` (or one with a
    // stray trailing newline from awkward block scalars) is stored trimmed,
    // so downstream `loadCommandPrompt` — which resolves the literal filename
    // — sees the same name the author meant instead of failing at runtime
    // with a confusing "not found".
    const node = loopNode(
      withNodes(
        '  - id: my-loop\n    loop:\n      command: "  my-loop-cmd  "\n      until_bash: "true"\n      max_iterations: 3\n'
      )
    );
    expect(node.loop.command).toBe('my-loop-cmd');
    expect(node.loop.prompt).toBeUndefined();
  });

  it('should not false-positive the $nodeId.output ref scan on a command-backed loop with a sibling that consumes its output', () => {
    // The ref scan skips a loop with no inline prompt: it must (a) not crash trying
    // to read the missing prompt, and (b) still register the loop's id so a sibling
    // can reference `$my-loop.output` like any other node output.
    const nodes = parsedNodes(`
name: loop-cmd-with-sibling
description: Command-backed loop with a downstream consumer
nodes:
  - id: my-loop
    loop:
      command: my-loop-cmd
      until_bash: "true"
      max_iterations: 3
  - id: consumer
    depends_on: [my-loop]
    prompt: "Process the loop output: $my-loop.output"
`);
    expect(nodes).toHaveLength(2);
  });

  it.each([
    [
      'a well-formed loop_group',
      `  - id: grp
    loop_group:
      until_bash: "true"
      max_iterations: 3
      nodes:
        - id: work
          prompt: "do work"
          depends_on: []
`,
    ],
    [
      'a loop_group until_bash referencing a direct body output',
      `  - id: group
    loop_group:
      until_bash: "test $ready-flag.output = ready"
      max_iterations: 2
      nodes:
        - id: ready-flag
          bash: "echo ready"
`,
    ],
    [
      'a body prompt referencing an outer-DAG node via $nodeId.output',
      `  - id: setup
    bash: "echo hi"
  - id: grp
    depends_on: [setup]
    loop_group:
      until_bash: "true"
      max_iterations: 3
      nodes:
        - id: work
          prompt: "Use this context: $setup.output"
`,
    ],
  ])('should accept %s', (_, nodes) => {
    parseWorkflowYaml(withNodes(nodes));
  });

  it.each<[string, string, string[]]>([
    [
      'a loop node that declares no completion channel',
      '  - id: bad-loop\n    loop:\n      prompt: "Do stuff"\n      max_iterations: 5\n',
      ['completion channel', 'loop.until_bash'],
    ],
    [
      'a loop node with invalid max_iterations',
      '  - id: bad-loop\n    loop:\n      prompt: "Do stuff"\n      until_bash: "true"\n      max_iterations: 0\n',
      ['max_iterations'],
    ],
    [
      'a node with both loop and command',
      '  - id: bad\n    command: my-cmd\n    loop:\n      prompt: "Do stuff"\n      until_bash: "true"\n      max_iterations: 5\n',
      ['mutually exclusive'],
    ],
    [
      'a node with both loop and bash',
      '  - id: bad\n    bash: "echo hi"\n    loop:\n      prompt: "Do stuff"\n      until_bash: "true"\n      max_iterations: 5\n',
      ['mutually exclusive'],
    ],
    // The error names the "exactly one" rule and both candidate fields, so authors
    // immediately understand the conflict.
    [
      'a loop node with both loop.prompt and loop.command',
      '  - id: my-loop\n    loop:\n      prompt: "Do stuff."\n      command: my-loop-cmd\n      until_bash: "true"\n      max_iterations: 5\n',
      ['exactly one', 'loop.prompt', 'loop.command'],
    ],
    // The error offers both alternatives, so authors discover loop.command exists.
    [
      'a loop node with neither loop.prompt nor loop.command (message mentions both options)',
      '  - id: my-loop\n    loop:\n      until_bash: "true"\n      max_iterations: 5\n',
      ['loop.prompt', 'loop.command'],
    ],
    [
      "a loop node whose loop.command is an unsafe name ('../escape')",
      '  - id: my-loop\n    loop:\n      command: "../escape"\n      until_bash: "true"\n      max_iterations: 5\n',
      ['invalid command name', '../escape'],
    ],
    [
      'loop_group with a cyclic body',
      `  - id: grp
    loop_group:
      until_bash: "true"
      max_iterations: 5
      nodes:
        - id: a
          prompt: "a"
          depends_on: [b]
        - id: b
          prompt: "b"
          depends_on: [a]
`,
      ['loop_group', 'Cycle'],
    ],
    [
      'loop_group body depends_on referencing an unknown node',
      `  - id: grp
    loop_group:
      until_bash: "true"
      max_iterations: 5
      nodes:
        - id: a
          prompt: "a"
        - id: b
          prompt: "b"
          depends_on: [missing]
`,
      ['loop_group', 'unknown node'],
    ],
    [
      'a body prompt referencing a truly unknown node',
      `  - id: setup
    bash: "echo hi"
  - id: grp
    depends_on: [setup]
    loop_group:
      until_bash: "true"
      max_iterations: 3
      nodes:
        - id: work
          prompt: "Use this context: $nowhere.output"
`,
      ["unknown node '$nowhere.output'"],
    ],
    [
      'a body node id that shadows an outer-DAG node id',
      `  - id: setup
    bash: "echo hi"
  - id: grp
    depends_on: [setup]
    loop_group:
      until_bash: "true"
      max_iterations: 3
      nodes:
        - id: setup
          prompt: "shadows the outer setup node"
`,
      ['shadows a node id in the enclosing DAG'],
    ],
    // A wait pauses the loop only as the body's sole terminal sink; anywhere else it is
    // a load error (#2707 step 3, #4043).
    [
      'a mid-body wait even when a later wait is the sole terminal sink',
      `  - id: grp
    loop_group:
      until_bash: '[ "$second-gate.output.decision" = "approve" ]'
      max_iterations: 3
      nodes:
        - id: first-gate
          wait:
            attention: "Start?"
        - id: work
          depends_on: [first-gate]
          prompt: "do work"
        - id: second-gate
          depends_on: [work]
          wait:
            attention: "Continue?"
            form: approval
`,
      ["loop_group 'grp' body: wait node 'first-gate' must be the body's sole terminal sink"],
    ],
  ])('should reject %s', (_, nodes, messages) => {
    expectRejected(withNodes(nodes), messages);
  });

  it('should reject unknown loop_group until_bash refs with body-scope guidance', () => {
    const error = parseError(`
name: loop-group-unknown-completion-ref
description: Group completion references a node outside its visible scopes
nodes:
  - id: group
    loop_group:
      until_bash: "test $ghost.output = ready"
      max_iterations: 2
      nodes:
        - id: ready-flag
          bash: "echo ready"
`);
    expect(error).toContain("field 'loop_group.until_bash'");
    expect(error).toContain("unknown node '$ghost.output'");
    expect(error).toContain('loop_group body or current/enclosing DAG scope');
    expect(error).not.toContain('In a composed workflow');
  });

  // A loop's own provider call never applies `agents:`, so the field is refused at load
  // on every provider rather than warned about on one and honoured on another.
  it.each(['claude', 'codex', 'pi'])(
    'should reject agents: on a loop node that names provider %s',
    provider => {
      const error = parseError(
        withNodes(`  - id: grind
    provider: ${provider}
    agents:
      helper:
        description: d
        prompt: p
    loop:
      prompt: work
      until_bash: "true"
      max_iterations: 2
`)
      );
      expect(error).toContain("Node 'grind': 'agents' is not supported on loop nodes");
    }
  );

  describe('a loop that names agents:', () => {
    const root = useTempWorkflowRoot();

    it('is a load error discovery reports, which archon validate renders', async () => {
      const result = await discoverFiles(root(), {
        'loop-agents.yaml': `
name: loop-agents
description: A loop that names a role no provider starts for it
nodes:
  - id: grind
    agents:
      helper:
        description: d
        prompt: p
    loop:
      prompt: work
      until_bash: "true"
      max_iterations: 2
`,
      });
      const error = result.errors.find(e => e.filename === 'loop-agents.yaml');
      expect(error?.error).toContain("Node 'grind': 'agents' is not supported on loop nodes");
    });
  });

  describe('terminal sinks through include expansion', () => {
    const root = useTempWorkflowRoot();
    const block = `
name: block
description: Reusable step
nodes:
  - id: step
    prompt: do the reusable thing
`;

    it("counts an include: directive's own depends_on when computing terminal-sink status (review fix)", async () => {
      // 'check' has a dependent — the included 'review' node — so it is NOT the
      // body's terminal sink. Before the fix, an include directive's own
      // depends_on was excluded from the dependency set, so 'check' was silently
      // misclassified as terminal.
      const result = await discoverFiles(root(), {
        'block.yaml': block,
        'loop-group-gate-include-dependent.yaml': `
name: loop-group-gate-include-dependent
description: A downstream include node depends on the wait
nodes:
  - id: grp
    loop_group:
      until_bash: "exit 0"
      max_iterations: 3
      nodes:
        - id: check
          wait:
            attention: "Continue?"
        - id: review
          include: block
          depends_on: [check]
`,
      });
      const err = result.errors.find(e => e.filename === 'loop-group-gate-include-dependent.yaml');
      expect(err?.error).toContain("wait node 'check' must be the body's sole terminal sink");
    });

    it('counts an include: directive as a co-terminal sink (review fix)', async () => {
      // 'independent-include' has no dependents and nothing depends on it — a
      // second, genuine terminal sink alongside the wait. Before the fix, include
      // directives were excluded from the sink set entirely, so this second sink
      // was invisible and 'check' was wrongly treated as the sole terminal node.
      const result = await discoverFiles(root(), {
        'block.yaml': block,
        'loop-group-gate-include-co-terminal.yaml': `
name: loop-group-gate-include-co-terminal
description: An independent include node is a second terminal sink
nodes:
  - id: grp
    loop_group:
      until_bash: "exit 0"
      max_iterations: 3
      nodes:
        - id: check
          wait:
            attention: "Continue?"
        - id: independent-include
          include: block
`,
      });
      const err = result.errors.find(
        e => e.filename === 'loop-group-gate-include-co-terminal.yaml'
      );
      expect(err?.error).toContain("wait node 'check' must be the body's sole terminal sink");
    });
  });
});

describe('workflow (sub-run) nodes', () => {
  /** The node with `id` in a workflow that must load. */
  const loadedNode = (yaml: string, id: string): DagNode | undefined =>
    parsedNodes(yaml).find(n => n.id === id);

  it('loads a workflow with a valid workflow: node (input + depends_on)', () => {
    const sub = loadedNode(
      `
name: compose
description: Composes a sub-run
nodes:
  - id: plan
    prompt: "plan"
  - id: sub
    workflow: child-wf
    input: "$plan.output"
    depends_on: [plan]
  - id: after
    prompt: "after"
    depends_on: [sub]
`,
      'sub'
    );
    // A workflow: node is NOT expanded at load time (unlike include:).
    expect(sub && 'workflow' in sub ? sub.workflow : undefined).toBe('child-wf');
    expect(sub && 'input' in sub ? sub.input : undefined).toBe('$plan.output');
  });

  it.each([
    ['systemPrompt', '    systemPrompt: "context $ghost.output"'],
    [
      'agents.*.prompt',
      '    agents:\n      helper:\n        description: d\n        prompt: "use $ghost.output"',
    ],
    [
      'agents.*.description',
      '    agents:\n      helper:\n        description: "reads $ghost.output"\n        prompt: p',
    ],
  ])('catches a dangling $node.output ref in %s', (_, snippet) => {
    // These three are runtime substitution surfaces since #1764, so a dangling ref has
    // to fail at load like every other one — before it reaches the provider as text.
    expect(parseError(withNodes(`  - id: use\n    prompt: go\n${snippet}\n`))).toContain(
      "references unknown node '$ghost.output'"
    );
  });

  // Per-child worktree isolation (slice 2, PR-A) and explicit inheritance both load.
  it.each(['worktree', 'inherit'])("accepts isolation: '%s' on a workflow node", isolation => {
    parseWorkflowYaml(
      withNodes(`  - id: sub\n    workflow: child-wf\n    isolation: ${isolation}\n`)
    );
  });

  it.each<[string, string, (string | RegExp)[]]>([
    [
      'a workflow.input $output ref to an unknown node',
      '  - id: sub\n    workflow: child-wf\n    input: "$ghost.output"\n',
      ["references unknown node '$ghost.output'"],
    ],
    [
      "'with:' and 'input:' together on a workflow node (#2470)",
      '  - id: sub\n    workflow: child-wf\n    input: hello\n    with:\n      foo: bar\n',
      ["'with:' and 'input:'"],
    ],
    [
      "'retry:' on a workflow node",
      '  - id: sub\n    workflow: child-wf\n    retry:\n      max_attempts: 2\n',
      ["'retry' is not supported on workflow nodes"],
    ],
    [
      "'isolation:' on a non-workflow node (S1)",
      '  - id: think\n    prompt: "do a thing"\n    isolation: worktree\n',
      ['only supported on workflow'],
    ],
    [
      'a workflow node inside a loop_group body',
      '  - id: grp\n    loop_group:\n      until_bash: "true"\n      max_iterations: 3\n      nodes:\n        - id: bad\n          workflow: child-wf\n',
      ['loop_group', "'workflow' (sub-run) is not supported"],
    ],
    [
      'a node that sets both workflow and prompt (mutual exclusion)',
      '  - id: sub\n    workflow: child-wf\n    prompt: "also a prompt"\n',
      [/mutually exclusive/i],
    ],
    [
      'a fan_out.items ref to an unknown node (dangling ref)',
      '  - id: work\n    workflow: child-wf\n    fan_out:\n      items: "$ghost.output.tasks"\n',
      ["references unknown node '$ghost.output'"],
    ],
    // A real producer that is not an upstream dependency would race the fan-out.
    [
      'fan_out.items referencing a non-dependency producer',
      '  - id: plan\n    prompt: "emit tasks"\n  - id: work\n    workflow: child-wf\n    fan_out:\n      items: "$plan.output.tasks"\n',
      ['not an upstream dependency', 'depends_on'],
    ],
    [
      'a compose_fan_out items ref to an unknown node',
      '  - id: work\n    include: cfo-block\n    fan_out:\n      items: "$ghost.output"\n      as: item\n',
      ["references unknown node '$ghost.output'"],
    ],
    [
      'compose_fan_out items referencing a non-dependency producer',
      '  - id: list\n    bash: "echo []"\n  - id: work\n    include: cfo-block\n    fan_out:\n      items: "$list.output"\n      as: item\n',
      ['not an upstream dependency'],
    ],
    [
      'a dangling $node.output ref in a compose_fan_out with value',
      '  - id: work\n    include: cfo-block\n    with:\n      seed: "$ghost.output"\n    fan_out:\n      items: "[1, 2]"\n      as: item\n',
      ["references unknown node '$ghost.output'"],
    ],
    [
      'compose_fan_out with binding to a non-upstream producer',
      '  - id: seed\n    bash: "echo hi"\n  - id: work\n    include: cfo-block\n    with:\n      seed: "$seed.output"\n    fan_out:\n      items: "[1]"\n      as: item\n',
      ["binding 'with.seed'", 'not an upstream dependency'],
    ],
    [
      "'fan_out' on a non-workflow node",
      '  - id: think\n    prompt: "do a thing"\n    fan_out:\n      items: "$think.output"\n',
      ["'fan_out' is only supported on include or workflow nodes"],
    ],
    [
      "'fan_out.as' colliding with a 'with:' key (#2470)",
      '  - id: plan\n    prompt: "emit tasks"\n  - id: work\n    workflow: child-wf\n    depends_on: [plan]\n    with:\n      task: static\n    fan_out:\n      items: "$plan.output.tasks"\n      as: task\n',
      ['fan_out.as', 'collides'],
    ],
    [
      "'max_parallel: 0' (must be >= 1)",
      '  - id: plan\n    prompt: "emit tasks"\n  - id: work\n    workflow: child-wf\n    depends_on: [plan]\n    fan_out:\n      items: "$plan.output.tasks"\n      max_parallel: 0\n',
      [/max_parallel/],
    ],
    [
      'a fan_out workflow node inside a loop_group body',
      '  - id: grp\n    loop_group:\n      until_bash: "true"\n      max_iterations: 3\n      nodes:\n        - id: bad\n          workflow: child-wf\n          fan_out:\n            items: "$grp.output"\n',
      ['loop_group', "'workflow' (sub-run) is not supported"],
    ],
  ])('rejects %s', (_, nodes, messages) => {
    expectRejected(withNodes(nodes), messages);
  });

  it('accepts a valid fan_out node and defaults max_parallel=5, join=all_done', () => {
    const work = loadedNode(
      `
name: fan-ok
description: fan out over a produced item list
nodes:
  - id: plan
    prompt: "emit tasks"
  - id: work
    workflow: child-wf
    isolation: worktree
    depends_on: [plan]
    fan_out:
      items: "$plan.output.tasks"
`,
      'work'
    );
    const fanOut = work && 'fan_out' in work ? work.fan_out : undefined;
    expect(fanOut?.items).toBe('$plan.output.tasks');
    // Defaults applied by the schema.
    expect(fanOut?.max_parallel).toBe(5);
    // Independent children by default: a failed child must not discard its siblings'
    // output at the join. all_success is the opt-in for the genuinely dependent case.
    expect(fanOut?.join).toBe('all_done');
    // The explicit isolation the author wrote survives the transform.
    expect(work && 'isolation' in work ? work.isolation : undefined).toBe('worktree');
  });

  it.each([2, 'all'])('accepts explicit workflow fan-out parallelism %s', parallelism => {
    const node = loadedNode(
      `
name: fan-window
description: explicit child window
nodes:
  - id: list
    bash: echo '[]'
  - id: questions
    workflow: child-wf
    depends_on: [list]
    fan_out:
      items: "$list.output"
      max_parallel: ${parallelism}
`,
      'questions'
    );
    expect(node && 'fan_out' in node && node.fan_out?.max_parallel).toBe(parallelism);
  });

  it('reports a field error for an invalid fan-out with a padded include target', () => {
    const error = parseError(
      `
name: compose-invalid
description: invalid composed join
nodes:
  - id: work
    include: '  child-block  '
    fan_out:
      items: '[]'
      as: item
      join: first_success
`
    );
    expect(error).toContain("'fan_out.join'");
    expect(error).toContain('first_success');
    expect(error).not.toContain('YAML syntax error');
  });

  it('does NOT infer isolation from fan_out — an omitted isolation stays omitted', () => {
    const work = loadedNode(
      `
name: fan-no-iso
description: fan out with no isolation declared
nodes:
  - id: plan
    prompt: "emit tasks"
  - id: work
    workflow: child-wf
    depends_on: [plan]
    fan_out:
      items: "$plan.output.tasks"
`,
      'work'
    );
    // A child gets a worktree ONLY when the author writes `isolation: worktree`.
    // Fanning out is not a write operation, so it never implies one.
    expect(work && 'isolation' in work ? work.isolation : undefined).toBeUndefined();
  });

  it("accepts 'fan_out.as' now that the $INPUTS channel exists (#2470)", () => {
    const node = loadedNode(
      `
name: fan-as
description: as names the per-item $INPUTS channel
nodes:
  - id: plan
    prompt: "emit tasks"
  - id: work
    workflow: child-wf
    depends_on: [plan]
    fan_out:
      items: "$plan.output.tasks"
      as: task
`,
      'work'
    );
    expect(node && 'fan_out' in node ? node.fan_out?.as : undefined).toBe('task');
  });
});

describe('discovery', () => {
  const root = useTempWorkflowRoot();

  it('lists an unaddressable name as a load error, not a workflow', async () => {
    const result = await discoverFiles(root(), {
      'bad.yaml': withNodes('  - id: n\n    prompt: p\n', '"v1..2"'),
    });
    expect(result.workflows).toEqual([]);
    expect(result.errors).toMatchObject([{ filename: 'bad.yaml', workflowName: 'v1..2' }]);
  });

  // Expansion rebuilds every workflow and strips its node-affecting layer, so the
  // run-owned fields core reads from a discovered workflow must be carried through.
  it('keeps workflow-level run policy fields through expansion', async () => {
    const result = await discoverFiles(root(), {
      'policy.yaml': [
        'name: policy',
        'description: d',
        'worktree:',
        '  enabled: false',
        'container:',
        '  enabled: true',
        '  write_back: auto',
        'tags: [GitLab, Review]',
        'mutates_checkout: false',
        'budget:',
        '  max_work_units: 3',
        'deprecated:',
        '  message: Switch instead.',
        'nodes:',
        '  - id: n',
        '    prompt: p',
        '',
      ].join('\n'),
    });
    expect(result.errors).toEqual([]);
    expect(result.workflows[0].workflow).toMatchObject({
      worktree: { enabled: false },
      container: { enabled: true, write_back: 'auto' },
      tags: ['GitLab', 'Review'],
      mutates_checkout: false,
      budget: { max_work_units: 3 },
      deprecated: { message: 'Switch instead.' },
    });
  });
});

describe('include nodes', () => {
  const root = useTempWorkflowRoot();

  it('should load and expand a workflow with an include node', async () => {
    const result = await discoverFiles(root(), {
      'block.yaml': `
name: block
description: Reusable building block
nodes:
  - id: first
    prompt: "first"
  - id: second
    prompt: "second"
    depends_on: [first]
`,
      'parent.yaml': `
name: parent
description: Includes the block
nodes:
  - id: setup
    bash: "echo setup"
  - id: sub
    include: block
    depends_on: [setup]
  - id: finish
    prompt: "finish"
    depends_on: [sub]
`,
    });
    expect(result.errors.filter(e => e.filename === 'parent.yaml')).toHaveLength(0);

    const parent = result.workflows.find(w => w.workflow.name === 'parent');
    expect(parent).toBeDefined();
    const ids = parent!.workflow.nodes.map(n => n.id);
    // include node is gone; block nodes are namespaced under the include id.
    expect(ids).toContain('sub__first');
    expect(ids).toContain('sub__second');
    expect(ids).not.toContain('sub');
    expect(parent!.workflow.nodes.some(n => 'include' in n)).toBe(false);

    // Entry node (block's `first`) inherits the include node's upstream dep.
    const entry = parent!.workflow.nodes.find(n => n.id === 'sub__first');
    expect(entry?.depends_on).toEqual(['setup']);
    // Downstream node's depends_on: [sub] rewired to the block's sink.
    const finish = parent!.workflow.nodes.find(n => n.id === 'finish');
    expect(finish?.depends_on).toEqual(['sub__second']);
  });

  it('should error two files that declare the same workflow name', async () => {
    const result = await discoverFiles(root(), {
      'first.yaml': withNodes('  - id: a\n    prompt: "a"\n', 'dup-name'),
      'second.yaml': withNodes('  - id: b\n    prompt: "b"\n', 'dup-name'),
    });
    // Overrides are by filename, not name — same-name files are ambiguous, so both are
    // dropped and errored rather than silently last-wins (which would make include
    // resolution order-dependent).
    expect(result.workflows.some(w => w.workflow.name === 'dup-name')).toBe(false);
    const dupErrors = result.errors.filter(e =>
      e.error.includes("Duplicate workflow name 'dup-name'")
    );
    expect(dupErrors.length).toBe(2);
    expect(dupErrors.map(e => e.filename).sort()).toEqual(['first.yaml', 'second.yaml']);
  });

  it('should drop a workflow whose include target is missing but keep others', async () => {
    const result = await discoverFiles(root(), {
      'broken-include.yaml': withNodes(
        '  - id: sub\n    include: does-not-exist\n',
        'broken-include'
      ),
      'healthy.yaml': withNodes('  - id: only\n    prompt: "hi"\n', 'healthy'),
    });
    // Broken workflow is dropped with an error; the healthy one still loads.
    expect(result.workflows.some(w => w.workflow.name === 'broken-include')).toBe(false);
    expect(result.workflows.some(w => w.workflow.name === 'healthy')).toBe(true);
    // Expansion errors are re-keyed to the includer's real filename (not the workflow name).
    const err = result.errors.find(e => e.filename === 'broken-include.yaml');
    expect(err).toBeDefined();
    expect(err?.error).toContain('not found');
  });

  it('reports why an include target failed to load instead of calling it missing', async () => {
    const result = await discoverFiles(root(), {
      'broken-block.yaml': withNodes('  - id: bad\n    depends_on: [nowhere]\n', 'broken-block'),
      'includer.yaml': withNodes('  - id: sub\n    include: broken-block\n', 'includer'),
    });
    const blockError = result.errors.find(e => e.filename === 'broken-block.yaml');
    expect(blockError?.workflowName).toBe('broken-block');
    const err = result.errors.find(e => e.filename === 'includer.yaml');
    expect(err?.error).toBe(
      `Node 'sub': include target 'broken-block' failed to load from broken-block.yaml: ${blockError?.error}`
    );
  });

  it('rejects a loop that reaches a budgeted workflow through include: (#2814)', async () => {
    const result = await discoverFiles(root(), {
      'looping-block.yaml':
        'name: looping-block\ndescription: block\nnodes:\n  - id: spin\n    loop:\n      until_bash: "true"\n      max_iterations: 2\n      prompt: p\n',
      'budgeted-parent.yaml':
        'name: budgeted\ndescription: d\nbudget:\n  max_spend_usd: 2.5\nnodes:\n  - id: blk\n    include: looping-block\n',
    });
    const err = result.errors.find(e => e.filename === 'budgeted-parent.yaml');
    expect(err?.error).toContain("node 'blk__spin' is a loop node");
    expect(result.workflows.some(w => w.workflow.name === 'looping-block')).toBe(true);
  });

  it.each([
    [
      'a suspension-capable path inside a composed fan-out block',
      'gated-block',
      'nodes:\n  - id: approve\n    wait:\n      attention: Approve?\n',
      `  - id: items
    bash: "echo []"
  - id: wait-for-time
    wait:
      duration_ms: 60000
  - id: fan-block
    include: gated-block
    depends_on: [items]
    fan_out:
      items: "$items.output"
      as: item
`,
    ],
    [
      'composed fan-out blocks that hide a wait',
      'waiting-block',
      'nodes:\n  - id: delay\n    wait:\n      duration_ms: 60000\n',
      `  - id: items-a
    bash: "echo []"
  - id: items-b
    bash: "echo []"
  - id: fan-block-a
    include: waiting-block
    depends_on: [items-a]
    fan_out:
      items: "$items-a.output"
      as: item
  - id: fan-block-b
    include: waiting-block
    depends_on: [items-b]
    fan_out:
      items: "$items-b.output"
      as: item
`,
    ],
  ])('rejects %s', async (_, blockName, blockNodes, parentNodes) => {
    // A wait and a suspending composed block must not race for the run cursor.
    const result = await discoverFiles(root(), {
      [`${blockName}.yaml`]: `name: ${blockName}\ndescription: block\n${blockNodes}`,
      'cfo-suspension.yaml': withNodes(parentNodes, 'cfo-suspension'),
    });
    const err = result.errors.find(e => e.filename === 'cfo-suspension.yaml');
    expect(err).toBeDefined();
    expect(err?.error).toContain('contains unsupported suspension-capable path');
  });

  it('should compile block commands from a configured custom command folder', async () => {
    const customCmds = join(root(), 'my-cmds');
    await mkdir(customCmds, { recursive: true });
    await writeFile(join(customCmds, 'custom-runner.md'), 'Summarize $sib.output for the report.');
    await writeWorkflowFile(
      root(),
      'cc-block.yaml',
      `
name: cc-block
description: block whose command lives in a custom folder
nodes:
  - id: sib
    bash: "echo hi"
  - id: runner
    command: custom-runner
    depends_on: [sib]
`
    );
    await writeWorkflowFile(
      root(),
      'cc-parent.yaml',
      withNodes('  - id: rev\n    include: cc-block\n', 'cc-parent')
    );

    const result = await discoverWorkflowsWithConfig(root(), () =>
      Promise.resolve({
        defaults: { loadDefaultWorkflows: false },
        commands: { folder: 'my-cmds' },
      })
    );
    expect(result.errors.filter(error => error.filename === 'cc-parent.yaml')).toHaveLength(0);
    const parent = result.workflows.find(
      workflow => workflow.workflow.name === 'cc-parent'
    )?.workflow;
    const runner = parent?.nodes.find(node => node.id === 'rev__runner');
    expect(inlinePrompt(runner) ?? '').toBe('Summarize $rev__sib.output for the report.');
  });
});

describe('cancel nodes', () => {
  it('should parse a valid cancel node', () => {
    const nodes = parsedNodes(`
name: cancel-test
description: Cancel node test
nodes:
  - id: check
    bash: "echo ok"
  - id: stop
    depends_on: [check]
    cancel: "Precondition failed"
`);
    expect(nodes).toHaveLength(2);
    const node1 = nodes[1];
    expect(isHaltNode(node1)).toBe(true);
    if (isHaltNode(node1)) {
      expect(node1.reason).toBe('Precondition failed');
    }
  });

  it('should reject cancel node with empty reason', () => {
    expect(
      parseWorkflow(withNodes('  - id: stop\n    cancel: ""\n'), 'cancel-empty.yaml').error
    ).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// #2637 — node-local `with:` bindings on command/script nodes, and JSON-valued
// `with:` maps. Load-time validation: shape, whole-ref grammar, upstream
// dependency, env-key uniqueness, and the ignored-elsewhere warning.
// ---------------------------------------------------------------------------

describe('node-local with: bindings (#2637)', () => {
  it('accepts and round-trips typed values and a binding directive on command and script nodes', () => {
    const { workflow } = parseWorkflowYaml(`
name: bind-ok
description: node-local bindings load and survive the transform
nodes:
  - id: producer
    prompt: emit
    output_format:
      type: object
      properties:
        green: { type: boolean }
  - id: consume
    command: review
    depends_on: [producer]
    with:
      green: $producer.output.green
      typed: 42
      guarded:
        from: $producer.output.green
        if_skipped: false
  - id: emit
    script: console.log("x")
    runtime: bun
    depends_on: [producer]
    with:
      payload: $producer.output
`);
    const consume = workflow.nodes.find(n => n.id === 'consume');
    expect(nodeWith(consume)).toEqual({
      green: '$producer.output.green',
      typed: 42,
      guarded: { from: '$producer.output.green', if_skipped: false },
    });
    const emit = workflow.nodes.find(n => n.id === 'emit');
    expect(nodeWith(emit)).toEqual({
      payload: '$producer.output',
    });
  });

  it('accepts typed JSON values on a workflow node with: map (previously a load error)', () => {
    const { workflow } = parseWorkflowYaml(`
name: typed-with
description: pure relaxation — with values are JSON now
nodes:
  - id: sub
    workflow: some-child
    with:
      flag: true
      count: 3
      tags: [a, b]
`);
    const sub = workflow.nodes.find(n => n.id === 'sub');
    expect(nodeWith(sub)).toEqual({
      flag: true,
      count: 3,
      tags: ['a', 'b'],
    });
  });

  it('rejects a binding ref to an unknown producer at load time', () => {
    const result = parseWorkflow(
      `
name: bind-unknown
description: binding names a node that does not exist
nodes:
  - id: consume
    command: review
    with:
      v: $ghost.output
`,
      'bind-unknown.yaml'
    );
    expect(result.error?.error).toContain("references unknown node '$ghost.output'");
  });

  it('rejects a binding whose producer is not an upstream dependency, naming the fix', () => {
    const result = parseWorkflow(
      `
name: bind-not-upstream
description: producer exists but there is no depends_on edge
nodes:
  - id: producer
    prompt: emit
  - id: consume
    command: review
    with:
      v: $producer.output
`,
      'bind-not-upstream.yaml'
    );
    expect(result.error?.error).toContain(
      "add 'producer' to 'consume'.depends_on so its value is produced first"
    );
  });

  it('rejects a directive whose from is not a whole ref, and enforces upstream for directive refs too', () => {
    const badFrom = parseWorkflow(
      `
name: bind-bad-from
description: from must be exactly one whole ref
nodes:
  - id: producer
    prompt: emit
  - id: consume
    command: review
    depends_on: [producer]
    with:
      v:
        from: "prefix $producer.output"
`,
      'bind-bad-from.yaml'
    );
    expect(badFrom.error?.error).toContain(
      "'from' must be exactly one whole '$node.output[.a.b]' reference"
    );

    const notUpstream = parseWorkflow(
      `
name: bind-directive-race
description: directive producer without a depends_on edge
nodes:
  - id: producer
    prompt: emit
  - id: consume
    command: review
    with:
      v:
        from: $producer.output.green
`,
      'bind-directive-race.yaml'
    );
    expect(notUpstream.error?.error).toContain("add 'producer' to 'consume'.depends_on");
  });

  it('does not validate output references in an if_skipped literal default', () => {
    const result = parseWorkflow(
      `
name: bind-default-literal
description: defaults are delivered literally when a producer is skipped
nodes:
  - id: producer
    prompt: emit
  - id: consume
    command: review
    depends_on: [producer]
    with:
      value:
        from: $producer.output
        if_skipped: $not-a-producer.output
`,
      'bind-default-literal.yaml'
    );
    expect(result.error).toBeNull();
  });

  it('rejects an object binding value that is not the directive shape, naming both accepted forms', () => {
    const result = parseWorkflow(
      `
name: bind-bad-object
description: plain object literals are reserved for the directive
nodes:
  - id: consume
    command: review
    with:
      v:
        some: thing
`,
      'bind-bad-object.yaml'
    );
    expect(result.error?.error).toContain('must be a binding directive');
    expect(result.error?.error).toContain('literal value');
  });

  it('rejects two binding names that fold to one INPUTS_<UPPER_SNAKE> env key', () => {
    const result = parseWorkflow(
      `
name: bind-env-collision
description: foo-bar and foo_bar collide on INPUTS_FOO_BAR
nodes:
  - id: emit
    script: console.log("x")
    runtime: bun
    with:
      foo-bar: a
      foo_bar: b
`,
      'bind-env-collision.yaml'
    );
    expect(result.error?.error).toContain("both map to env var 'INPUTS_FOO_BAR'");
  });

  it('rejects with: on a node type that cannot deliver it', () => {
    const result = parseWorkflow(
      `
name: with-ignored
description: with on bash never reaches the script
nodes:
  - id: run
    bash: echo hi
    with: [ignored]
`,
      'with-ignored.yaml'
    );
    expect(result.error?.error).toContain(
      "'with' is only supported on command, script, include or workflow nodes, not on bash nodes."
    );
  });
});

describe('attention wait labels', () => {
  const parseLabels = (labels: string, dependsOn = '[plan]') =>
    parseWorkflow(
      `name: labeled
description: Labels on an attention wait
nodes:
  - id: plan
    bash: echo '{}'
  - id: other
    bash: echo '{}'
  - id: ask
    depends_on: ${dependsOn}
    wait:
      attention: CI is red. Retry?
      labels: ${labels}
`,
      'labeled.yaml'
    );

  it('loads literal labels and labels that reference an upstream output', () => {
    expect(parseLabels('{ ci: "$plan.output.cause", area: delivery }').error).toBeNull();
  });

  it('rejects a label key a CLI filter could not name', () => {
    expect(parseLabels('{ "ci=x": other }').error).not.toBeNull();
  });

  it('rejects a label that references a node the wait does not depend on', () => {
    expect(parseLabels('{ ci: "$other.output.cause" }').error?.error).toContain(
      "field 'wait.labels.ci' references '$other.output', which is not an upstream dependency"
    );
  });
});
