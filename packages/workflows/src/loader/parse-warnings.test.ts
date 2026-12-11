// @archon-test-isolated
import {
  discoverFiles,
  mockLogger,
  parseError,
  parseWorkflow,
  parseWorkflowYaml,
  useTempWorkflowRoot,
} from './test-utils';
import { describe, it, expect } from 'bun:test';

/**
 * Most warnings are raised by `parseWorkflow` and are asserted on its result. The
 * loop_group sink-shape warnings (#2756) are raised only by discovery, on the
 * EXPANDED graph, so a fixture containing a `loop_group` asserts its warnings through
 * `discoveredWarnings`: a parse-only assertion that no warning fires would pass while
 * discovery added one.
 */
const workflowLines = (lines: string[]): string =>
  ['name: test', 'description: test', ...lines].join('\n');

const parsedWarnings = (lines: string[]): string[] =>
  parseWorkflowYaml(workflowLines(lines)).warnings;

describe('single conditional dependency trigger rule warning (#3783)', () => {
  const CONDITIONAL_JOIN = 'needs a successful dependency';

  it.each([
    {
      label: 'its only dependency is conditional',
      deps: ['a'],
      rule: 'none_failed_min_one_success',
      warns: true,
    },
    {
      label: 'its only dependency is unconditional',
      deps: ['c'],
      rule: 'none_failed_min_one_success',
      warns: false,
    },
    {
      label: 'it joins conditional branches',
      deps: ['a', 'b'],
      rule: 'none_failed_min_one_success',
      warns: false,
    },
    {
      label: 'it joins conditional and unconditional nodes',
      deps: ['a', 'c'],
      rule: 'none_failed_min_one_success',
      warns: false,
    },
    {
      label: 'it uses all_done after a conditional node',
      deps: ['a'],
      rule: 'all_done',
      warns: false,
    },
  ])('warns=$warns when $label', ({ deps, rule, warns }) => {
    const { warnings } = parseWorkflowYaml(`name: conditional-join
description: Conditional join warning
inputs:
  run: {}
nodes:
  - id: a
    bash: echo a
    when: "$INPUTS.run == true"
  - id: b
    bash: echo b
    when: "$INPUTS.run != true"
  - id: c
    bash: echo c
  - id: join
    bash: echo joined
    depends_on: ${JSON.stringify(deps)}
    trigger_rule: ${rule}
`);
    const advisories = warnings.filter(w => w.includes(CONDITIONAL_JOIN));
    expect(advisories).toHaveLength(warns ? 1 : 0);
    if (warns) {
      expect(advisories[0]).toContain("Node 'join'");
      expect(advisories[0]).toContain("'a'");
      expect(advisories[0]).toContain('all_done');
      expect(advisories[0]).toContain('/reference/workflow-language/#trigger_rule-values');
    }
  });

  it('warns when the only dependency is a conditional include', () => {
    const { warnings } = parseWorkflowYaml(`name: conditional-include-join
description: Join after a conditional block
inputs:
  run: {}
nodes:
  - id: inc
    include: block
    when: "$INPUTS.run == true"
  - id: join
    depends_on: [inc]
    trigger_rule: none_failed_min_one_success
    bash: echo joined
`);
    expect(warnings.filter(w => w.includes(CONDITIONAL_JOIN))).toEqual([
      expect.stringContaining("Node 'join'"),
    ]);
  });

  it('warns inside a loop_group body', () => {
    const { warnings } = parseWorkflowYaml(`name: conditional-loop-join
description: Conditional join inside a loop
inputs:
  run: {}
nodes:
  - id: group
    loop_group:
      until_bash: exit 0
      max_iterations: 1
      nodes:
        - id: optional
          bash: echo optional
          when: "$INPUTS.run == true"
        - id: join
          depends_on: [optional]
          trigger_rule: none_failed_min_one_success
          bash: echo joined
`);
    expect(warnings.filter(w => w.includes(CONDITIONAL_JOIN))).toEqual([
      expect.stringContaining("Node 'join'"),
    ]);
  });

  describe('through include expansion', () => {
    const root = useTempWorkflowRoot();

    it('does not warn inside a block that a conditional include skips as a whole', async () => {
      // Expansion copies the include's `when` onto the block's entry node, so judging the
      // expanded graph would flag `inc__join` even though the whole block skipping is the intent.
      const result = await discoverFiles(root(), {
        'block.yaml': `name: block
description: Unconditional reusable join
nodes:
  - id: up
    bash: echo up
  - id: join
    depends_on: [up]
    trigger_rule: none_failed_min_one_success
    bash: echo joined
`,
        'top.yaml': `name: top
description: Conditional composition
inputs:
  run: {}
nodes:
  - id: inc
    include: block
    when: "$INPUTS.run == true"
`,
      });
      expect(result.errors).toEqual([]);
      expect(result.workflows).toHaveLength(2);
      for (const { parseWarnings } of result.workflows) {
        expect((parseWarnings ?? []).filter(w => w.includes(CONDITIONAL_JOIN))).toEqual([]);
      }
    });
  });
});

describe('parse warnings channel (#3444)', () => {
  it('reports parse warnings to the author without logging them at warn', () => {
    // Discovery parses every workflow on each list or run, so a warn log here
    // would repeat for workflows nobody asked about. The warnings array is the
    // channel validate, list, run, and the API read.
    mockLogger.warn.mockClear();
    const yaml = `
name: parse-warnings
description: A workflow-level typo and a node typo
modle: sonnet
nodes:
  - id: typo
    bash: echo hi
    contxt: fresh
`;
    for (let parse = 0; parse < 2; parse++) {
      const result = parseWorkflow(yaml, 'parse-warnings.yaml');
      expect(result.error).toBeNull();
      expect(result.warnings).toHaveLength(2);
    }
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });
});

describe('unknown key warnings (#2213)', () => {
  it('should warn when a node has an unknown key', () => {
    const pw = parsedWarnings([
      'nodes:',
      '  - id: plan',
      '    command: my-command',
      '    unknown_field: true',
    ]);
    expect(pw.length).toBe(1);
    expect(pw[0]).toContain("unknown key 'unknown_field'");
    expect(pw[0]).toContain('will be ignored');
  });

  it('should hint when a workflow-level key is misplaced on a node', () => {
    const pw = parsedWarnings([
      'nodes:',
      '  - id: plan',
      '    command: my-command',
      '    tags: [review]',
    ]);
    expect(pw.length).toBe(1);
    expect(pw[0]).toContain("unknown key 'tags'");
    expect(pw[0]).toContain("'tags' is valid at workflow level, not on individual nodes.");
  });

  it('rejects a key owned by another node mode, naming node, key and owner (#2478)', () => {
    expect(
      parseError(
        workflowLines(['nodes:', '  - id: plan', '    prompt: plan it', '    runtime: bun'])
      )
    ).toBe(
      "DAG node validation failed: Node 'plan': 'runtime' is only supported on script nodes, not on prompt nodes."
    );
  });

  it('should warn when the workflow itself has an unknown key', () => {
    const pw = parsedWarnings(['max_retries: 3', 'nodes:', '  - id: n', '    prompt: p']);
    expect(pw.length).toBe(1);
    expect(pw[0]).toContain("unknown key 'max_retries'");
  });

  it('should not warn for valid node keys', () => {
    expect(
      parsedWarnings([
        'nodes:',
        '  - id: n',
        '    prompt: hello',
        '    model: some-model',
        '    context: fresh',
      ])
    ).toEqual([]);
  });

  it('should collect warnings from multiple nodes', () => {
    const pw = parsedWarnings([
      'nodes:',
      '  - id: a',
      '    prompt: hello',
      '    typo_key: 1',
      '  - id: b',
      '    bash: echo hi',
      '    another_typo: 2',
    ]);
    expect(pw.length).toBe(2);
    expect(pw[0]).toContain("Node 'a'");
    expect(pw[1]).toContain("Node 'b'");
  });

  it('should hint when a node-only key is misplaced at workflow level', () => {
    // 'command' is valid on nodes but not at workflow level
    const pw = parsedWarnings(['command: my-command', 'nodes:', '  - id: n', '    prompt: p']);
    expect(pw.length).toBe(1);
    expect(pw[0]).toContain("'command'");
    expect(pw[0]).toContain('valid on individual nodes');
  });

  describe('nested keys', () => {
    const root = useTempWorkflowRoot();

    const discoveredWarnings = async (lines: string[]): Promise<string[]> => {
      const result = await discoverFiles(root(), { 'test.yaml': workflowLines(lines) });
      expect(result.workflows.length).toBe(1);
      return [...(result.workflows[0].parseWarnings ?? [])];
    };

    it.each([
      [
        'retry:',
        [
          '  - id: n',
          '    prompt: hello',
          '    retry:',
          '      max_attempts: 2',
          '      backoff_ms: 5000',
        ],
        'retry.backoff_ms',
      ],
      [
        'context:',
        [
          '  - id: source',
          '    prompt: source',
          '  - id: consumer',
          '    prompt: consumer',
          '    depends_on: [source]',
          '    context:',
          '      resume: source',
          '      fork: false',
        ],
        'context.fork',
      ],
      // The agent id is author-chosen, so it must appear in the path verbatim
      // rather than being reported as an unknown key itself.
      [
        'an agents entry',
        [
          '  - id: n',
          '    prompt: hello',
          '    agents:',
          '      my-agent:',
          '        description: does things',
          '        prompt: do it',
          '        disallowed_tools: [Bash]',
        ],
        'agents.my-agent.disallowed_tools',
      ],
    ])('should warn on an unknown key inside %s', (_, nodeLines, key) => {
      const pw = parsedWarnings(['nodes:', ...nodeLines]);
      expect(pw.length).toBe(1);
      expect(pw[0]).toContain(`unknown key '${key}'`);
    });

    it('should accept every strict wait key at the nested warning boundary', () => {
      expect(
        parsedWarnings([
          'nodes:',
          '  - id: duration',
          '    wait:',
          '      duration_ms: 1000',
          '  - id: until',
          '    depends_on: [duration]',
          '    wait:',
          "      until: '2026-09-01T12:00:00Z'",
          '  - id: event',
          '    depends_on: [until]',
          '    wait:',
          '      event: checks.complete',
          '      deadline_ms: 60000',
          '  - id: attention',
          '    depends_on: [event]',
          '    wait:',
          '      attention: Re-run CI, then resume.',
        ])
      ).toEqual([]);
    });

    it('should warn on an unknown key on a loop_group body node', async () => {
      const pw = await discoveredWarnings([
        'nodes:',
        '  - id: refine',
        '    loop_group:',
        '      until_bash: "exit 0"',
        '      max_iterations: 3',
        '      nodes:',
        '        - id: check',
        '          prompt: check it',
        '          contxt: fresh',
      ]);
      expect(pw.length).toBe(1);
      expect(pw[0]).toContain("Node 'refine' → loop_group node 'check'");
      expect(pw[0]).toContain("unknown key 'contxt'");
    });

    it('should warn on an unknown key inside the loop_group control block', async () => {
      const pw = await discoveredWarnings([
        'nodes:',
        '  - id: refine',
        '    loop_group:',
        '      until_bash: "exit 0"',
        '      max_iterations: 3',
        '      max_attempts: 4', // not a loop control field
        '      nodes:',
        '        - id: check',
        '          prompt: check it',
      ]);
      expect(pw.length).toBe(1);
      expect(pw[0]).toContain("unknown key 'loop_group.max_attempts'");
    });

    it('should warn on an unknown key inside a workflow-level worktree block', () => {
      const pw = parsedWarnings([
        'worktree:',
        '  enabled: true',
        '  base_branch: main', // worktree policy has only `enabled`
        'nodes:',
        '  - id: n',
        '    prompt: p',
      ]);
      expect(pw.length).toBe(1);
      expect(pw[0]).toContain("Workflow 'test'");
      expect(pw[0]).toContain("unknown key 'worktree.base_branch'");
    });

    it('should not warn on valid nested keys, including a clean loop_group body', async () => {
      const pw = await discoveredWarnings([
        'worktree:',
        '  enabled: true',
        'nodes:',
        '  - id: refine',
        '    loop_group:',
        '      until_bash: "exit 0"',
        '      max_iterations: 3',
        '      nodes:',
        '        - id: check',
        '          prompt: check it',
        '          retry:',
        '            max_attempts: 2',
        '            delay_ms: 1000',
      ]);
      expect(pw).toEqual([]);
    });

    it('should not treat free-form output_format keys as unknown', () => {
      expect(
        parsedWarnings([
          'nodes:',
          '  - id: n',
          '    prompt: hello',
          '    output_format:',
          '      type: object',
          '      properties:',
          '        anything_at_all:',
          '          type: string',
        ])
      ).toEqual([]);
    });
  });
});

describe('loop_group pause-sink warnings (#2707, #4043)', () => {
  const root = useTempWorkflowRoot();

  const discoveredWarnings = async (yaml: string): Promise<string[]> => {
    const result = await discoverFiles(root(), { 'test.yaml': yaml });
    expect(result.errors).toHaveLength(0);
    expect(result.workflows).toHaveLength(1);
    return [...(result.workflows[0].parseWarnings ?? [])];
  };

  it('should accept an attention-terminated loop_group whose completion reads the answer, with no warning', async () => {
    expect(
      await discoveredWarnings(`
name: loop-group-attention-terminal
description: An attention wait as the body's sole terminal sink, completion reading its decision
nodes:
  - id: grp
    loop_group:
      until_bash: 'decision=$check.output.decision; [ "$decision" = "approve" ]'
      max_iterations: 3
      nodes:
        - id: work
          prompt: "do work. Feedback: $LOOP_PREV.check.output.text"
        - id: check
          depends_on: [work]
          wait:
            attention: "Continue?"
            form: approval
`)
    ).toEqual([]);
  });

  it('does not ask until_bash to read a terminal pause that its own when: can skip', async () => {
    expect(
      await discoveredWarnings(`
name: loop-group-conditional-attention
description: Ask only when blocked
nodes:
  - id: grp
    loop_group:
      until_bash: test $work.output != blocked
      max_iterations: 3
      nodes:
        - id: work
          bash: "printf done"
        - id: ask
          depends_on: [work]
          when: "$work.output == 'blocked'"
          wait:
            attention: "Unblock?"
`)
    ).toEqual([]);
  });

  it("warns when until_bash does not reference the loop_group's terminal attention wait", async () => {
    const pw = (
      await discoveredWarnings(`
name: loop-group-pause-completion-not-referenced
description: A pause-terminated body whose completion channel ignores the answer
nodes:
  - id: grp
    loop_group:
      until_bash: "exit 0"
      max_iterations: 3
      nodes:
        - id: work
          prompt: "do work"
        - id: check
          depends_on: [work]
          wait:
            attention: "Continue?"
`)
    ).filter(w => w.includes('does not reference'));
    expect(pw).toHaveLength(1);
    expect(pw[0]).toContain("Node 'check'");
    expect(pw[0]).toContain('$check.output');
  });
});

describe('loop_group sinks and the attention wait migration', () => {
  const root = useTempWorkflowRoot();

  const discoveredWarnings = async (lines: string[]): Promise<string[]> => {
    const result = await discoverFiles(root(), { 'test.yaml': workflowLines(lines) });
    expect(result.workflows.length).toBe(1);
    return [...(result.workflows[0].parseWarnings ?? [])];
  };

  it("a rework that repeats reads $LOOP_PREV, keeping the wait as the body's sink", async () => {
    const groupLines = (bodyLines: string[]): string[] => [
      'nodes:',
      '  - id: grp',
      '    loop_group:',
      '      until_bash: \'decision=$review.output.decision; test "$decision" = approve\'',
      '      max_iterations: 3',
      '      nodes:',
      ...bodyLines,
    ];
    expect(
      await discoveredWarnings(
        groupLines([
          '        - id: rework',
          '          prompt: "Revise. Feedback, if any: $LOOP_PREV.review.output.text"',
          '        - id: review',
          '          depends_on: [rework]',
          '          wait: { attention: ok?, form: approval }',
        ])
      )
    ).toEqual([]);

    // A rework node after the wait, as a one-shot replacement writes it, cannot repeat.
    expect(
      parseError(
        workflowLines(
          groupLines([
            '        - id: review',
            '          wait: { attention: ok?, form: approval }',
            '        - id: rework',
            '          depends_on: [review]',
            '          when: "$review.output.decision == \'reject\'"',
            '          prompt: "Revise: $review.output.text"',
          ])
        )
      )
    ).toContain("wait node 'review' must be the body's sole terminal sink");
  });

  it('does not warn on attention waits, the replacement', () => {
    expect(
      parsedWarnings([
        'nodes:',
        '  - id: ask',
        '    wait:',
        '      attention: Which base?',
        '      form: select',
        '      options:',
        '        - id: use-main',
        '        - id: use-dev',
        '  - id: stop',
        '    depends_on: [ask]',
        '    when: "$ask.output.decision == \'use-dev\'"',
        '    cancel: not supported yet',
      ])
    ).toEqual([]);
  });

  /**
   * The sink-shape checks judge the EXPANDED graph (#2756). An `include:` is a
   * legal loop_group body entry, so the shape these checks exist to catch can
   * arrive through composition — and pre-expansion there is nothing but an
   * unresolved include id to look at.
   */
  describe('include-composed sinks (#2756)', () => {
    /** Discover a parent plus a reusable block and return the PARENT's warnings. */
    const parentWarningsFor = async (parent: string[], block: string[]): Promise<string[]> => {
      const result = await discoverFiles(root(), {
        'parent.yaml': parent.join('\n'),
        'block.yaml': block.join('\n'),
      });
      expect(result.errors).toEqual([]);
      const found = result.workflows.find(w => w.workflow.name === 'parent');
      expect(found).toBeDefined();
      return [...(found?.parseWarnings ?? [])];
    };
    /** A parent whose loop_group body ends in `review`, an include of `target`. */
    const parentIncluding = (target: string, untilBash = '"exit 0"'): string[] => [
      'name: parent',
      'description: composes a block as the loop sink',
      'nodes:',
      '  - id: outer',
      '    loop_group:',
      `      until_bash: ${untilBash}`,
      '      max_iterations: 5',
      '      nodes:',
      '        - id: step-a',
      '          bash: "echo work"',
      '        - id: review',
      `          include: ${target}`,
      '          depends_on: [step-a]',
    ];
    const waitBlock = [
      'name: wait-block',
      'description: reusable approval',
      'nodes:',
      '  - id: check',
      '    wait:',
      '      attention: ok?',
      '      form: approval',
    ];

    it("rejects an included wait that is not the expanded body's sole terminal sink", async () => {
      const result = await discoverFiles(root(), {
        'parent.yaml': [
          'name: parent',
          'description: composes a wait block mid-body',
          'nodes:',
          '  - id: outer',
          '    loop_group:',
          '      until_bash: "exit 0"',
          '      max_iterations: 5',
          '      nodes:',
          '        - id: review',
          '          include: wait-block',
          '        - id: after',
          '          depends_on: [review]',
          '          bash: "echo more work"',
        ].join('\n'),
        'block.yaml': waitBlock.join('\n'),
      });
      expect(result.workflows.some(w => w.workflow.name === 'parent')).toBe(false);
      expect(result.errors.find(e => e.filename === 'parent.yaml')?.error).toContain(
        "wait node 'review__check' must be the body's sole terminal sink"
      );
    });

    it("accepts a composed wait sink whose decision the group's until_bash reads", async () => {
      // The wait is the expanded body's sole terminal sink and 'until_bash' reaches it
      // through the include alias, which expansion rewrites to the namespaced id — the
      // completion-reference half of the #2707 step 3 check has to see it rewritten.
      expect(
        await parentWarningsFor(
          parentIncluding('wait-block', 'test "$review.output.decision" = approve'),
          waitBlock
        )
      ).toEqual([]);
    });

    it('does not warn when the composed sink has no pause to escalate', async () => {
      expect(
        await parentWarningsFor(parentIncluding('work-block'), [
          'name: work-block',
          'description: reusable deterministic work',
          'nodes:',
          '  - id: check',
          '    bash: "echo checked"',
        ])
      ).toEqual([]);
    });
  });

  it('does NOT warn on until_bash or until_field alone', async () => {
    expect(
      await discoveredWarnings([
        'nodes:',
        '  - id: iterate',
        '    loop:',
        '      prompt: work',
        '      until_bash: "exit 0"',
        '      max_iterations: 5',
        '  - id: grp',
        '    depends_on: [iterate]',
        '    loop_group:',
        '      until_bash: "exit 0"',
        '      max_iterations: 3',
        '      nodes:',
        '        - id: work',
        '          prompt: do work',
      ])
    ).toEqual([]);
  });
});
