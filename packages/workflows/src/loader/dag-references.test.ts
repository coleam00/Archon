// @archon-test-isolated
import {
  discoverFiles,
  discoverWorkflows,
  expectRejected,
  inlinePrompt,
  parseError,
  parseWorkflowYaml,
  useTempWorkflowRoot,
} from './test-utils';
import { describe, it, expect } from 'bun:test';
import { mkdir, writeFile } from 'fs/promises';
import { join } from 'path';
import { validateDagStructure } from './dag-structure';
import { SLOT_SPEC, type TemplateSlotName } from '../template-walker';
import { commandBodies } from '../test-utils';

describe('DAG output ref validation', () => {
  // One keyword is enough here: output-ref.test.ts proves the contract each composition
  // keyword declares; these prove the loader checks templates, conditions and
  // prior-iteration references against it.
  for (const keyword of ['allOf']) {
    for (const mixed of [false, true]) {
      const schema = {
        ...(mixed ? { properties: { direct: { type: 'number' } } } : {}),
        [keyword]: [
          { properties: { proposal: { anyOf: [{ properties: { action: { type: 'string' } } }] } } },
        ],
      };
      const workflow = (field: string) =>
        Bun.YAML.stringify({
          name: 'composed-output',
          description: 'Composed declaration references',
          nodes: [
            { id: 'review', bash: 'echo review', output_format: schema },
            {
              id: 'consume',
              bash: `echo $review.output.${field}`,
              when: `$review.output.${field} == 'add'`,
              depends_on: ['review'],
            },
          ],
        });
      it(`accepts ${mixed ? 'mixed' : 'composition-only'} ${keyword} paths in templates and conditions`, () => {
        parseWorkflowYaml(workflow('proposal.action'));
      });
      it(`refuses undeclared ${mixed ? 'mixed' : 'composition-only'} ${keyword} paths`, () => {
        for (const field of ['extra', 'proposal.typo']) {
          expectRejected(workflow(field), [`$review.output.${field}`, 'not declared']);
        }
      });
    }
    it(`checks composed ${keyword} paths in prior-iteration references`, () => {
      const workflow = (field: string) =>
        Bun.YAML.stringify({
          name: 'composed-loop',
          description: 'Prior composed declaration references',
          nodes: [
            {
              id: 'refine',
              loop_group: {
                until_bash: 'true',
                max_iterations: 2,
                nodes: [
                  {
                    id: 'work',
                    bash: 'echo work',
                    output_format: {
                      [keyword]: [
                        {
                          properties: { proposal: { properties: { action: { type: 'string' } } } },
                        },
                      ],
                    },
                  },
                  {
                    id: 'guarded',
                    bash: `echo $LOOP_PREV.work.output.${field}`,
                    when: `$LOOP_PREV.work.output.${field} == 'add'`,
                    depends_on: ['work'],
                  },
                ],
              },
            },
          ],
        });
      parseWorkflowYaml(workflow('proposal.action'));
      expectRejected(workflow('proposal.typo'), ['typo', 'not declared']);
    });
    it(`refuses undeclared fields in empty ${keyword} contracts`, () => {
      expectRejected(
        Bun.YAML.stringify({
          name: 'empty-composed',
          description: 'Empty strict contract',
          nodes: [
            { id: 'source', bash: 'echo source', output_format: { [keyword]: [true] } },
            { id: 'consumer', bash: 'echo $source.output.extra', depends_on: ['source'] },
          ],
        }),
        ['$source.output.extra', 'not declared']
      );
    });
  }

  it.each([
    [
      'nested output paths in attention messages',
      `name: nested-attention-output
description: Nested structured output in an attention wait
nodes:
  - id: review
    prompt: Review the proposal
    output_format:
      type: object
      properties:
        proposal:
          type: object
          properties:
            action: { type: string }
            text: { type: string }
          required: [action, text]
      required: [proposal]
  - id: gate
    wait:
      attention: |
        Proposed: $review.output.proposal.action
        $review.output.proposal.text
    depends_on: [review]
`,
    ],
    [
      'nested canonical output paths in when conditions',
      `name: nested-when-output
description: Nested structured output in a condition
nodes:
  - id: review
    bash: echo review
  - id: apply
    bash: echo apply
    depends_on: [review]
    when: "$review.output.proposal.action == 'add'"
`,
    ],
    [
      'nested prior-iteration output paths in loop-group conditions',
      `name: nested-loop-prev-output
description: Nested structured output from a prior iteration
nodes:
  - id: refine
    loop_group:
      until_bash: "true"
      max_iterations: 2
      nodes:
        - id: work
          bash: echo work
        - id: guarded
          bash: echo guarded
          depends_on: [work]
          when: "$LOOP_PREV.work.output.proposal.action == 'add'"
`,
    ],
    [
      '$LOOP_PREV in a loop_group body when condition',
      `name: loop-prev-when
description: Prior iteration condition
nodes:
  - id: refine
    loop_group:
      until_bash: "true"
      max_iterations: 2
      nodes:
        - id: work
          prompt: work
        - id: guarded
          prompt: guarded
          depends_on: [work]
          when: "$LOOP_PREV.work.output == 'done'"
`,
    ],
    [
      'output refs that use valid existing node IDs',
      `name: valid-refs
description: Valid output refs
nodes:
  - id: classify
    prompt: "Classify the input"
  - id: implement
    prompt: "Fix this: $classify.output"
    depends_on: [classify]
    when: "$classify.output.type == 'BUG'"
`,
    ],
  ])('accepts %s', (_, yaml) => {
    parseWorkflowYaml(yaml);
  });

  it.each<[string, string, (string | RegExp)[]]>([
    [
      'when: referencing an unknown node output',
      `name: bad-when-ref
description: Unknown output ref in when
nodes:
  - id: classify
    prompt: "Classify the input"
  - id: implement
    prompt: "Implement the fix"
    depends_on: [classify]
    when: "$clasify.output == 'BUG'"
`,
      [/unknown node/i, 'clasify'],
    ],
    [
      'prompt: referencing an unknown node output',
      `name: bad-prompt-ref
description: Unknown output ref in prompt
nodes:
  - id: analyze
    prompt: "Analyze the code"
  - id: fix
    prompt: "Fix this: $analyize.output"
    depends_on: [analyze]
`,
      [/unknown node/i, 'analyize'],
    ],
    // bash: (like script/cancel/wait.attention/until_bash) is substituted at
    // runtime, so a dangling ref there silently resolves to '' — it must be caught
    // at load time, same as prompt/when refs.
    [
      'a dangling bash node $nodeId.output ref',
      `name: bash-unknown-ref
description: Bash node with a dangling output ref
nodes:
  - id: step1
    prompt: "Do step 1"
  - id: step2
    bash: "echo $typo.output"
    depends_on: [step1]
`,
      ['$typo.output'],
    ],
    // A script node stands in for the other code/text surfaces the scan covers.
    [
      'a dangling script/cancel/wait.attention/until_bash ref',
      `name: script-unknown-ref
description: Script node with a dangling output ref
nodes:
  - id: step1
    prompt: "Do step 1"
  - id: step2
    script: "console.log($missing.output)"
    runtime: bun
    depends_on: [step1]
`,
      ['$missing.output'],
    ],
    [
      '$nodeId.output inside fenced code blocks in prompt: bodies',
      `name: fenced-doc
description: Prompt body with a fenced code example mentioning a literal output ref
nodes:
  - id: writer
    prompt: |
      Author a workflow that uses a script node:

      \`\`\`yaml
      script: |
        const data = $other-node.output;
        console.log(data);
      \`\`\`
`,
      ['$other-node.output'],
    ],
    [
      '$nodeId.output inside inline backtick code in prompt: bodies',
      `name: inline-doc
description: Prompt body that mentions a placeholder via inline backticks
nodes:
  - id: writer
    prompt: |
      Use \`$nodeId.output\` to reference a sibling node's output.
      For Python, prefer \`json.loads("""$nodeId.output""")\`.
`,
      ['$nodeId.output'],
    ],
    [
      'a dangling shorthand when ref',
      `name: bad-when-shorthand
description: dangling shorthand condition
nodes:
  - id: task
    prompt: work
    when: "$caller.status == 'ok'"
`,
      ["field 'when'", '$caller.status'],
    ],
    // The scan reads the body verbatim, so a real (unknown) ref in prose and a
    // fenced example are both live; the prose one is reported first.
    [
      'an unknown $nodeId.output ref outside code',
      `name: mixed-ref
description: Real (unknown) ref in prose plus a fenced doc example
nodes:
  - id: step1
    prompt: |
      Build on $missing-node.output to do the work.

      Example:

      \`\`\`
      const x = $other-node.output;
      \`\`\`
`,
      ['missing-node'],
    ],
    [
      '$nodeId.output inside fenced code in loop.prompt',
      `name: loop-fenced
description: Loop with a fenced doc example in its prompt
nodes:
  - id: my-loop
    loop:
      prompt: |
        Iterate. Example syntax:

        \`\`\`
        $other-node.output
        \`\`\`
      until_bash: "true"
      max_iterations: 3
`,
      ['$other-node.output'],
    ],
  ])('rejects %s', (_, yaml, expected) => {
    expectRejected(yaml, expected);
  });

  it('rejects unknown and non-upstream output refs in wait conditions', () => {
    const waitWorkflow = (nodes: string): string =>
      `name: bad-wait-ref\ndescription: Invalid output refs in waits\nnodes:\n${nodes}`;

    expect(
      parseError(
        waitWorkflow(`  - id: schedule
    bash: echo 2026-08-25T22:00:00Z
  - id: wait-for-window
    wait:
      until: "$schedule.output"
`)
      )
    ).toContain('not an upstream dependency');
    expect(
      parseError(
        waitWorkflow(`  - id: wait-for-checks
    wait:
      event: "$missing.output"
      deadline_ms: 60000
`)
      )
    ).toContain("unknown node '$missing.output'");
    expect(
      parseError(
        waitWorkflow(`  - id: check
    bash: echo failed
  - id: wait-for-action
    wait:
      attention: "Rerun $check.output, then resume."
`)
      )
    ).toContain('not an upstream dependency');
  });

  describe('after include expansion', () => {
    const root = useTempWorkflowRoot();

    it('treats $INPUTS.output as a declared input macro before include expansion', async () => {
      const result = await discoverFiles(root(), {
        'input-output-block.yaml': `name: input-output-block
description: Block with an input named output
inputs:
  output:
    required: true
nodes:
  - id: review
    prompt: "Review $INPUTS.output"
`,
        'input-output-parent.yaml': `name: input-output-parent
description: Includes the input output block
nodes:
  - id: inc
    include: input-output-block
    with:
      output: bound-value
`,
      });
      expect(result.errors).toHaveLength(0);
      const parent = result.workflows.find(
        item => item.workflow.name === 'input-output-parent'
      )?.workflow;
      const review = parent?.nodes.find(node => node.id === 'inc__review');
      expect(inlinePrompt(review)).toBe('Review bound-value');
    });
  });
});

describe('when: whole-output comparison against an AI producer (#2566)', () => {
  /** A workflow whose `decide` node gates on `when` after the given producer nodes. */
  const gated = (producers: string, when: string, dependsOn: string): string =>
    `name: whole-output
description: Compares a node's whole output
nodes:
${producers}
  - id: decide
    prompt: "Decide"
    depends_on: [${dependsOn}]
    when: "${when}"
`;

  it('rejects a bare $node.output comparison when the producer is a prompt node', () => {
    const message = parseError(
      gated(
        '  - id: analyze\n    prompt: "Analyze the issue"',
        "$analyze.output == 'BUG'",
        'analyze'
      )
    );
    expect(message).toContain("compares the whole output of AI node 'analyze'");
    // The message must name the fix, not just the problem.
    expect(message).toContain('output_format');
    expect(message).toContain("$analyze.output.status == 'BUG'");
  });

  it.each([
    // A command file is a prompt in another file.
    [
      'a command producer',
      '  - id: analyze\n    command: analyze-issue',
      "$analyze.output == 'BUG'",
      'analyze',
      'analyze',
    ],
    [
      'a numeric operator',
      '  - id: score\n    prompt: "Score it"',
      "$score.output > '80'",
      'score',
      'score',
    ],
    [
      'a compound expression',
      '  - id: flag\n    bash: "echo yes"\n  - id: analyze\n    prompt: "Analyze"',
      "$flag.output == 'yes' && $analyze.output == 'BUG'",
      'flag, analyze',
      'analyze',
    ],
  ])('rejects it for %s', (_, producers, when, dependsOn, producer) => {
    expect(parseError(gated(producers, when, dependsOn))).toContain(
      `whole output of AI node '${producer}'`
    );
  });

  it('rejects it for a loop producer', () => {
    const message = parseError(
      gated(
        '  - id: refine\n    loop:\n      prompt: "Refine until done"\n      until_bash: "true"\n      max_iterations: 3',
        "$refine.output == 'DONE'",
        'refine'
      )
    );
    expect(message).toContain("whole output of AI node 'refine'");
    // Since #2563 a `loop:` is schema-capable, so it gets the SAME remedy as a
    // prompt node: declare output_format and compare a field. (A `loop_group:` still
    // gets its own reason — it never calls the provider itself.)
    expect(message).toContain("Declare 'output_format'");
  });

  it('rejects it for a loop_group producer', () => {
    const message = parseError(
      gated(
        '  - id: refine\n    loop_group:\n      until_bash: "true"\n      max_iterations: 3\n      nodes:\n        - id: body\n          prompt: "Do a pass"',
        "$refine.output == 'DONE'",
        'refine'
      )
    );
    expect(message).toContain("whole output of AI node 'refine'");
    expect(message).toContain("last iteration's raw text");
  });

  it('rejects it for a loop_group producer that declares output_format, for its own reason', () => {
    // Unlike `loop:`, a loop_group KEEPS `output_format` through the transform — so the
    // "dropped at parse" reason would be wrong here. The group is still rejected
    // because its completion returns the last iteration's text, never the JSON.
    const message = parseError(
      gated(
        `  - id: refine
    output_format:
      type: object
      properties:
        status:
          type: string
    loop_group:
      until_bash: "true"
      max_iterations: 3
      nodes:
        - id: body
          prompt: "Do a pass"`,
        "$refine.output == 'DONE'",
        'refine'
      )
    );
    expect(message).toContain("last iteration's raw text");
    expect(message).not.toContain("dropped from a 'loop:' node");
  });

  it('rejects it from a loop_group body referencing an enclosing AI node', () => {
    expect(
      parseError(`name: ai-enclosing
description: Body node branching on an outer AI node's whole output
nodes:
  - id: analyze
    prompt: "Analyze"
  - id: refine
    depends_on: [analyze]
    loop_group:
      until_bash: "true"
      max_iterations: 3
      nodes:
        - id: body
          prompt: "Do a pass"
          when: "$analyze.output == 'BUG'"
`)
    ).toContain("whole output of AI node 'analyze'");
  });

  it.each([
    // A bash producer's stdout is author-controlled and exact.
    [
      'a bash producer',
      `  - id: check\n    bash: "test -f README.md && echo 'true' || echo 'false'"`,
      "$check.output == 'true'",
      'check',
    ],
    [
      'a script producer',
      `  - id: check\n    runtime: bun\n    script: "console.log('ok')"`,
      "$check.output == 'ok'",
      'check',
    ],
    // A certified exec node's whole output is its canonical JSON document — still
    // author-controlled and exact, so the #2566 rejection has no reason to fire.
    [
      'a script producer that declares a contract (#2453)',
      `  - id: check
    runtime: bun
    script: "console.log('{\\"ok\\":true}')"
    output_format:
      type: object
      properties:
        ok: { type: boolean }
      required: [ok]`,
      "$check.output.ok == 'true'",
      'check',
    ],
    [
      'an AI producer that declares output_format',
      `  - id: analyze
    prompt: "Analyze"
    output_format:
      type: object
      properties:
        status:
          type: string`,
      "$analyze.output == '{}'",
      'analyze',
    ],
    // `output_format` reaches a LoopNode — it runs its own sendQuery — so the loop's
    // output IS the validated JSON document and declaring a schema is a real opt-out,
    // exactly as it is for a prompt node (#2563).
    [
      'a loop producer that declares an output_format (#2563)',
      `  - id: refine
    output_format:
      type: object
      properties:
        status:
          type: string
    loop:
      prompt: "Refine until done"
      until_bash: "true"
      max_iterations: 3`,
      "$refine.output == 'DONE'",
      'refine',
    ],
    [
      'a field access on an AI producer',
      '  - id: analyze\n    prompt: "Analyze"',
      "$analyze.output.status == 'BUG'",
      'analyze',
    ],
  ])('accepts %s', (_, producers, when, dependsOn) => {
    parseWorkflowYaml(gated(producers, when, dependsOn));
  });

  it('accepts a $INPUTS ref, which names no producer at all', () => {
    parseWorkflowYaml(`name: inputs-when
description: Branching on a caller-supplied input
inputs:
  mode:
    default: fast
nodes:
  - id: fast-path
    prompt: "Go fast"
    when: "$INPUTS.mode == 'fast'"
`);
  });

  it('rejects an unparseable when:', () => {
    const message = parseError(
      gated('  - id: analyze\n    prompt: "Analyze"', "$analyze.output = 'BUG'", 'analyze')
    );
    expect(message).toContain("Node 'decide' field 'when'");
    expect(message).toContain('unsupported condition syntax');
  });

  describe('after include expansion', () => {
    const root = useTempWorkflowRoot();

    it('fires on the FLATTENED graph, catching a hazard that only appears after include expansion', async () => {
      // The block's sink is an AI node; the caller gates on `$blk.output`, which the
      // expander rewrites to that sink. Pre-expansion the producer is an `include:`
      // node (exempt), so only the post-expansion revalidation can catch this.
      const result = await discoverFiles(root(), {
        'block.yaml': `name: block
description: block whose sink is an AI node
nodes:
  - id: verdict
    prompt: "Give a verdict"
`,
        'includes-block.yaml': `name: includes-block
description: gates on an included block's whole output
nodes:
  - id: blk
    include: block
  - id: act
    prompt: "Act"
    depends_on: [blk]
    when: "$blk.output == 'PASS'"
`,
      });
      expect(result.workflows.find(w => w.workflow.name === 'includes-block')).toBeUndefined();
      const error = result.errors.find(e => e.filename.includes('includes-block'));
      expect(error?.error).toContain('compares the whole output of AI node');
    });
  });
});

describe('$LOOP_PREV node refs (#5696)', () => {
  const loop = (body: string, untilBash = 'true') => `name: loop-prev-refs
description: Prior-round refs
nodes:
  - id: rounds
    loop_group:
      until_bash: ${JSON.stringify(untilBash)}
      max_iterations: 2
      nodes:
        - id: check
          bash: echo '{"outcome":"return"}'
          output_format:
            type: object
            properties: { outcome: { type: string } }
            required: [outcome]
${body}`;

  it('refuses an id that is no node of an enclosing body, in when: and in text', () => {
    for (const field of ['when', 'bash']) {
      const value =
        field === 'when'
          ? `"$LOOP_PREV.chek.output.outcome == 'return'"`
          : '"echo $LOOP_PREV.chek.output.outcome"';
      expectRejected(
        loop(`        - id: fix\n          bash: echo fix\n          ${field}: ${value}\n`),
        ['$LOOP_PREV.chek.output']
      );
    }
  });

  it('refuses an unknown id in until_bash and accepts the group body there', () => {
    expectRejected(loop('', 'test "$LOOP_PREV.nope.output" = x'), [
      "field 'loop_group.until_bash' references '$LOOP_PREV.nope.output'",
    ]);
    parseWorkflowYaml(loop('', 'test "$LOOP_PREV.check.output.outcome" = return'));
  });

  it('accepts refs across nested bodies in both directions', () => {
    parseWorkflowYaml(
      loop(`        - id: outer-reader
          bash: echo $LOOP_PREV.inner-work.output
        - id: inner
          depends_on: [outer-reader]
          loop_group:
            until_bash: "true"
            max_iterations: 1
            nodes:
              - id: inner-work
                bash: echo $LOOP_PREV.check.output.outcome
                when: "$LOOP_PREV.check.output.outcome == 'return'"
`)
    );
  });

  describe('to an include', () => {
    const root = useTempWorkflowRoot();
    const inner = `name: inner
description: Returns a fixed outcome.
returns: say
nodes:
  - id: say
    bash: echo '{"outcome":"return"}'
    output_format:
      type: object
      properties: { outcome: { type: string } }
      required: [outcome]
`;
    const outer = (fixWhen: string, verdictInBody = true) => {
      const verdict = (indent: string) => `${indent}- id: verdict\n${indent}  include: inner\n`;
      return `name: outer
description: Reads an include's previous round.
nodes:
${verdictInBody ? '' : verdict('  ')}  - id: rounds
${verdictInBody ? '' : '    depends_on: [verdict]\n'}    loop_group:
      until_bash: "true"
      max_iterations: 2
      nodes:
        - id: fix
          bash: echo fix
          when: "${fixWhen}"
${verdictInBody ? `${verdict('        ')}          depends_on: [fix]\n          trigger_rule: all_done\n` : ''}`;
    };
    const load = (yaml: string) =>
      discoverFiles(root(), { 'inner.yaml': inner, 'outer.yaml': yaml });

    it('loads a field the included workflow returns', async () => {
      const result = await load(outer("$LOOP_PREV.verdict.output.outcome == 'return'"));
      expect(result.errors).toEqual([]);
      const fix = result.workflows
        .find(w => w.workflow.name === 'outer')
        ?.workflow.nodes.flatMap(n => ('loop_group' in n ? n.loop_group.nodes : []))
        .find(n => n.id === 'fix');
      expect(fix?.when).toBe("$LOOP_PREV.verdict__say.output.outcome == 'return'");
    });

    it('refuses a field the included workflow does not return', async () => {
      const result = await load(outer("$LOOP_PREV.verdict.output.outcom == 'return'"));
      const error = result.errors.find(e => e.filename.includes('outer'))?.error;
      expect(error).toContain('outcom');
    });

    it('refuses an include outside the loop body', async () => {
      const result = await load(outer("$LOOP_PREV.verdict.output.outcome == 'return'", false));
      const error = result.errors.find(e => e.filename.includes('outer'))?.error;
      expect(error).toContain(
        "Node 'fix' field 'when' references '$LOOP_PREV.verdict.output', which is not a node in an enclosing loop_group body"
      );
    });
  });
});

describe('output refs in command files (#5706)', () => {
  const body = (nodes: string) => `name: cmd
description: Reads a command file.
nodes:
${nodes}`;
  const check = (yaml: string, contents: Record<string, string | null>) =>
    validateDagStructure(parseWorkflowYaml(yaml).workflow.nodes, {
      commandContents: commandBodies(Object.entries(contents)),
    });
  const loopBody = (bodyNodes: string) =>
    body(`  - id: rounds
    loop_group:
      until_bash: "true"
      max_iterations: 2
      nodes:
${bodyNodes}`);

  it('refuses an unknown node in a command body, naming the file', () => {
    expect(
      check(body('  - id: b\n    command: hello\n'), {
        hello: 'Say hi. Prior: $nosuch.output.field',
      })
    ).toContain("Node 'b' field 'command hello.md' references unknown node '$nosuch.output'");
  });

  it('refuses a field the producer does not declare', () => {
    const yaml = body(`  - id: a
    bash: echo a
    output_format: { type: object, properties: { status: { type: string } } }
  - id: b
    command: hello
    depends_on: [a]
`);
    expect(check(yaml, { hello: 'Status: $a.output.status' })).toBeNull();
    expect(check(yaml, { hello: 'Status: $a.output.typo' })).toContain('$a.output.typo');
  });

  it('checks a loop command body', () => {
    const yaml = body(`  - id: l
    loop: { command: hello, until_bash: "true", max_iterations: 2 }
`);
    expect(check(yaml, { hello: 'Use $nosuch.output' })).toContain(
      "Node 'l' field 'loop.command hello.md' references unknown node '$nosuch.output'"
    );
  });

  it("judges a shared command file's $LOOP_PREV ref in each node's own scope", () => {
    const shared = { hello: '$LOOP_PREV.work.output' };
    const withWork = loopBody(`        - id: work
          bash: echo work
        - id: ask
          command: hello
          depends_on: [work]
`);
    expect(check(withWork, shared)).toBeNull();
    const withoutWork = loopBody(`        - id: ask
          command: hello
`);
    expect(check(withoutWork, shared)).toContain(
      "Node 'ask' field 'command hello.md' references '$LOOP_PREV.work.output', which is not a node in an enclosing loop_group body"
    );
    // Two consumers of one file in one workflow: only the body without 'work' is refused.
    const twoLoops = body(`  - id: first
    loop_group:
      until_bash: "true"
      max_iterations: 2
      nodes:
        - id: work
          bash: echo work
        - id: ask
          command: hello
          depends_on: [work]
  - id: second
    depends_on: [first]
    loop_group:
      until_bash: "true"
      max_iterations: 2
      nodes:
        - id: again
          command: hello
`);
    expect(check(twoLoops, shared)).toBe(
      "loop_group 'second' body: Node 'again' field 'command hello.md' references '$LOOP_PREV.work.output', which is not a node in an enclosing loop_group body"
    );
    // At top level a $LOOP_PREV ref is left to the pass where an include lands it.
    expect(check(body('  - id: ask\n    command: hello\n'), shared)).toBeNull();
  });

  it('leaves a missing command to the command validator', () => {
    expect(check(body('  - id: b\n    command: hello\n'), { hello: null })).toBeNull();
  });

  describe('at discovery', () => {
    const root = useTempWorkflowRoot();

    it('refuses a bad ref in a command file like the same text inline', async () => {
      const commands = join(root(), '.archon', 'commands');
      await mkdir(commands, { recursive: true });
      await writeFile(join(commands, 'hello.md'), 'Say hi. Prior: $nosuch.output.field');
      const workflow = (name: string, node: string) =>
        `name: ${name}\ndescription: Repro.\nnodes:\n  - id: a\n    bash: echo a\n  - id: b\n    depends_on: [a]\n${node}`;
      const result = await discoverFiles(root(), {
        'inlineref.yaml': workflow(
          'inlineref',
          '    prompt: "Say hi. Prior: $nosuch.output.field"\n'
        ),
        'cmdref.yaml': workflow('cmdref', '    command: hello\n'),
        'missing.yaml': workflow('missing', '    command: nosuch-command\n'),
      });
      const error = (file: string) => result.errors.find(e => e.filename === file)?.error;
      expect(error('inlineref.yaml')).toContain("references unknown node '$nosuch.output'");
      expect(error('cmdref.yaml')).toContain(
        "Node 'b' field 'command hello.md' references unknown node '$nosuch.output'"
      );
      expect(error('missing.yaml')).toBeUndefined();
      expect(result.workflows.map(w => w.workflow.name)).toEqual(['missing']);
    });

    it.each(['check', '.shared'])('names the resolved packaged command in %s', async folder => {
      const pack = join(root(), '.archon', 'workflows', 'demo');
      const flow = join(pack, 'check');
      const commands = join(pack, folder, 'commands');
      await mkdir(flow, { recursive: true });
      await mkdir(commands, { recursive: true });
      await writeFile(join(commands, 'hello.md'), 'Prior: $nosuch.output');
      await writeFile(
        join(flow, 'check.yaml'),
        'name: check\ndescription: Packaged.\nnodes:\n  - id: b\n    command: hello\n'
      );
      const result = await discoverWorkflows(root(), { loadDefaults: false });
      expect(result.errors.map(e => e.error)).toContainEqual(
        expect.stringContaining(
          `Node 'b' field 'command demo/${folder}/commands/hello.md' references unknown node '$nosuch.output'`
        )
      );
    });
  });
});

describe('when: a reference-shaped quoted literal is a literal', () => {
  const root = useTempWorkflowRoot();
  const gated = (when: string) => `name: literal-ref
description: Compares a field to a literal that looks like a reference
nodes:
  - id: a
    bash: echo '{"status":"x"}'
    output_format:
      type: object
      properties: { status: { type: string } }
      required: [status]
  - id: b
    bash: echo b
    depends_on: [a]
    when: "${when}"
`;

  it.each([
    "$a.output.status == '$ghost.x'",
    "$a.output.status == '$ghost.output'",
    "$a.output.status == '$ghost.output.x' || $a.status == '$LOOP_PREV.ghost.output'",
  ])('loads %s', when => {
    parseWorkflowYaml(gated(when));
  });

  it('still refuses an unknown node on the left-hand side', () => {
    expectRejected(gated("$ghost.output.status == '$a.x'"), ["field 'when'", '$ghost']);
  });

  it('keeps the literal when the block is included', async () => {
    const result = await discoverFiles(root(), {
      'block.yaml': gated("$a.output.status == '$a.status' && $a.status != 'done'").replace(
        'name: literal-ref',
        'name: block'
      ),
      'parent.yaml': `name: parent
description: includes the block
nodes:
  - id: inc
    include: block
`,
    });
    expect(result.errors).toEqual([]);
    const b = result.workflows
      .find(w => w.workflow.name === 'parent')
      ?.workflow.nodes.find(n => n.id === 'inc__b');
    expect(b?.when).toBe("$inc__a.output.status == '$a.status' && $inc__a.status != 'done'");
  });
});

describe('a reference reads only an upstream node (#8605)', () => {
  const getRoot = useTempWorkflowRoot();
  const yaml = (nodes: unknown[], extra: Record<string, unknown> = {}): string =>
    JSON.stringify({ name: 'order', description: 'Reference order', nodes, ...extra });
  const a = { id: 'a', bash: 'echo hello' };
  const loopGroup = (id: string, nodes: unknown[], extra: Record<string, unknown> = {}) => ({
    id,
    ...extra,
    loop_group: { until_bash: 'true', max_iterations: 1, nodes },
  });
  const missing = (reader: string, field: string, group = reader): string =>
    `Node '${reader}' field '${field}' references '$a.output', which is not an upstream dependency — add 'a' to '${group}'.depends_on so its output is produced first`;

  const loop = { prompt: 'go', until_bash: 'true', max_iterations: 1 };
  const fanOut = { items: '["x"]', as: 'item' };
  // Node 'b' reading 'a' in each slot an author can write, with the field its error names.
  const slots = {
    when: { field: 'when', node: { bash: 'true', when: "$a.output == 'hello'" } },
    systemPrompt: { field: 'systemPrompt', node: { prompt: 'go', systemPrompt: '$a.output' } },
    'agents.*.prompt': {
      field: 'agents.helper.prompt',
      node: { prompt: 'go', agents: { helper: { description: 'helps', prompt: '$a.output' } } },
    },
    'agents.*.description': {
      field: 'agents.helper.description',
      node: { prompt: 'go', agents: { helper: { description: '$a.output', prompt: 'help' } } },
    },
    'agent.prompt': { field: 'prompt', node: { prompt: 'Read $a.output' } },
    'binding.value': { field: 'with.v', node: { command: 'go', with: { v: '$a.output' } } },
    'binding.from': {
      field: 'with.v.from',
      node: { script: 'run', runtime: 'bun', with: { v: { from: '$a.output' } } },
    },
    'binding.if_skipped': 'literal data',
    'exec.bash': { field: 'bash', node: { bash: 'echo $a.output' } },
    'exec.script': { field: 'script', node: { script: 'String.raw`$a.output`', runtime: 'bun' } },
    'loop.prompt': { field: 'loop.prompt', node: { loop: { ...loop, prompt: '$a.output' } } },
    'loop.until_bash': {
      field: 'loop.until_bash',
      node: { loop: { ...loop, until_bash: 'test $a.output' } },
    },
    'loop.compiled_prompt': 'written by include expansion',
    'loop_group.until_bash': {
      field: 'loop_group.until_bash',
      node: {
        loop_group: {
          until_bash: 'own=$own.output; test "$own" = $a.output',
          max_iterations: 1,
          nodes: [{ id: 'own', bash: 'echo own' }],
        },
      },
    },
    'cancel.reason': { field: 'cancel', node: { cancel: 'Stop: $a.output' } },
    'wait.until': { field: 'wait.until', node: { wait: { until: '$a.output' } } },
    'wait.event': {
      field: 'wait.event',
      node: { wait: { event: '$a.output', deadline_ms: 1000 } },
    },
    'wait.attention': { field: 'wait.attention', node: { wait: { attention: '$a.output' } } },
    'wait.options': {
      field: 'wait.options',
      node: { wait: { attention: 'Pick', form: 'select', options: '$a.output.options' } },
    },
    'wait.recommendation': {
      field: 'wait.recommendation',
      node: {
        wait: {
          attention: 'Pick',
          form: 'select',
          options: [{ id: 'x' }, { id: 'y' }],
          recommendation: '$a.output.pick',
        },
      },
    },
    'wait.artifacts': {
      field: 'wait.artifacts',
      node: { wait: { attention: 'Ok?', artifacts: '$a.output.files' } },
    },
    'wait.artifacts.*': {
      field: 'wait.artifacts.0.path',
      node: {
        wait: {
          attention: 'Ok?',
          artifacts: [{ type: 'archon_artifact', run_id: '$WORKFLOW_ID', path: '$a.output.file' }],
        },
      },
    },
    'wait.labels.*': {
      field: 'wait.labels.approve',
      node: { wait: { attention: 'Ok?', form: 'approval', labels: { approve: '$a.output' } } },
    },
    'workflow.input': { field: 'input', node: { workflow: 'child', input: '$a.output' } },
    'workflow.with.*': {
      field: 'with.v',
      node: { workflow: 'child', with: { v: '$a.output' } },
    },
    'workflow.fan_out.items': {
      field: 'fan_out.items',
      node: { workflow: 'child', fan_out: { ...fanOut, items: '$a.output' } },
    },
    'compose_fan_out.with.*': {
      field: 'with.v',
      node: { include: 'block', with: { v: '$a.output' }, fan_out: fanOut },
    },
    'compose_fan_out.fan_out.items': {
      field: 'fan_out.items',
      node: { include: 'block', fan_out: { ...fanOut, items: '$a.output' } },
    },
    'composed.inputs.*': 'written by include expansion',
  } satisfies Record<TemplateSlotName, { field: string; node: Record<string, unknown> } | string>;

  it.each(
    Object.entries(slots).flatMap(([slot, reads]) =>
      typeof reads === 'string' ? [] : [[slot as TemplateSlotName, reads] as const]
    )
  )('refuses it in %s, and loads once the node depends on it', (slot, { field, node }) => {
    expect(SLOT_SPEC[slot].outputReference).toBe(true);
    // The whole message: the node, the reference and the dependency to add.
    expect(parseError(yaml([a, { id: 'b', ...node }]))).toBe(missing('b', field));
    parseWorkflowYaml(yaml([a, { id: 'b', depends_on: ['a'], ...node }]));
    // Reached through another node.
    parseWorkflowYaml(
      yaml([
        a,
        { id: 'mid', bash: 'true', depends_on: ['a'] },
        { id: 'b', depends_on: ['mid'], ...node },
      ])
    );
  });

  it('checks every reference in fan_out.items, not only the first', () => {
    const items = '[$a.output, $c.output]';
    const nodes = [a, { id: 'c', bash: 'echo 1' }];
    const work = {
      id: 'work',
      workflow: 'child',
      depends_on: ['a'],
      fan_out: { ...fanOut, items },
    };
    expectRejected(yaml([...nodes, work]), ["references '$c.output'", "add 'c' to 'work'"]);
  });

  it('names no dependency to add where none can help', () => {
    expectRejected(yaml([{ id: 'b', bash: 'echo $b.output' }]), [
      "references '$b.output', which is the node itself; a node cannot read its own output",
    ]);
    expectRejected(yaml([loopGroup('g', [{ id: 'work', bash: 'echo $g.output' }])]), [
      "references '$g.output', which encloses it, so its output is recorded only after 'work' has run",
    ]);
    const later = { id: 'later', bash: 'true', depends_on: ['b'] };
    const error = parseError(yaml([{ id: 'b', bash: 'echo $later.output' }, later]));
    expect(error).toContain("'later' itself waits for 'b', so it always runs later");
    expect(error).not.toContain('add ');
  });

  describe('from a loop_group body', () => {
    const readers: [string, Record<string, unknown>, string][] = [
      ['bash', { bash: 'echo $a.output' }, 'bash'],
      ['a with: value', { command: 'go', with: { v: '$a.output' } }, 'with.v'],
      ['a wait field', { wait: { attention: '$a.output' } }, 'wait.attention'],
      [
        'fan_out.items',
        { include: 'block', fan_out: { ...fanOut, items: '$a.output' } },
        'fan_out.items',
      ],
    ];
    it.each(readers)(
      '%s reads an outer node only when the group waits for it',
      (_, node, field) => {
        const body = [{ id: 'work', ...node }];
        expect(parseError(yaml([a, loopGroup('g', body)]))).toBe(
          `loop_group 'g' body: ${missing('work', field, 'g')}`
        );
        parseWorkflowYaml(yaml([a, loopGroup('g', body, { depends_on: ['a'] })]));
      }
    );

    it('names the outermost group that has to wait, through nested groups', () => {
      const nested = [loopGroup('inner', [{ id: 'work', bash: 'echo $a.output' }])];
      expect(parseError(yaml([a, loopGroup('outer', nested)]))).toBe(
        `loop_group 'outer' body: loop_group 'inner' body: ${missing('work', 'bash', 'outer')}`
      );
      parseWorkflowYaml(yaml([a, loopGroup('outer', nested, { depends_on: ['a'] })]));
      // A sibling of the inner group is that group's to wait for.
      expectRejected(yaml([loopGroup('outer', [a, ...nested])]), ["add 'a' to 'inner'.depends_on"]);
    });
  });

  it('refuses it in the files of command: and loop.command, at discovery', async () => {
    const root = getRoot();
    await mkdir(join(root, '.archon', 'commands'), { recursive: true });
    await writeFile(join(root, '.archon', 'commands', 'plan.md'), 'Read $a.output.');
    const files = {
      'agent.yaml': yaml([a, { id: 'b', command: 'plan' }], { name: 'agent' }),
      'loop.yaml': yaml(
        [a, { id: 'b', loop: { command: 'plan', until_bash: 'true', max_iterations: 1 } }],
        { name: 'loop' }
      ),
    };
    const { errors } = await discoverFiles(root, files);
    expect(errors.map(({ error }) => error).sort()).toEqual([
      missing('b', 'command plan.md'),
      missing('b', 'loop.command plan.md'),
    ]);
    // A run that started before the rule continues on the graph it has.
    const admitted = await discoverWorkflows(root, { loadDefaults: false, admittedRun: true });
    expect(admitted.errors).toEqual([]);
    expect(admitted.workflows).toHaveLength(2);
  });

  describe('through an include', () => {
    const block = (nodes: unknown[], extra: Record<string, unknown> = {}): string =>
      yaml(nodes, { name: 'block', ...extra });
    const errorOf = async (files: Record<string, string>): Promise<string | undefined> =>
      (await discoverFiles(getRoot(), files)).errors.find(e => e.filename === 'parent.yaml')?.error;

    it('reports a with: value where the author wrote it', async () => {
      const files = {
        'block.yaml': block([{ id: 'n', prompt: 'Use $INPUTS.x' }], { inputs: { x: {} } }),
        'parent.yaml': yaml([a, { id: 'inc', include: 'block', with: { x: '$a.output' } }]),
      };
      expect(await errorOf(files)).toBe(
        "Include 'inc' of workflow 'block' field 'with.x' references '$a.output', which is not an upstream dependency — add 'a' to 'inc'.depends_on so its output is produced first"
      );
      const admitted = await discoverWorkflows(getRoot(), {
        loadDefaults: false,
        admittedRun: true,
      });
      expect(admitted.errors).toEqual([]);
    });

    it('names the include whose returned node a command file reads', async () => {
      await mkdir(join(getRoot(), '.archon', 'commands'), { recursive: true });
      await writeFile(join(getRoot(), '.archon', 'commands', 'plan.md'), 'Read $inc.output.');
      const files = {
        'block.yaml': block([{ id: 'n', bash: 'echo n' }]),
        'parent.yaml': yaml([
          { id: 'inc', include: 'block' },
          { id: 'b', command: 'plan' },
        ]),
      };
      expect(await errorOf(files)).toBe(
        "Node 'b' field 'command plan.md' references '$inc.output', which is not an upstream dependency — add 'inc' to 'b'.depends_on so its output is produced first"
      );
    });

    // The default joins the caller's graph only when the block is inlined, so the reader is a
    // node of the block. 'first' is not the node the include returns.
    it('names the include for a default that a node of the block reads', async () => {
      const nodes = [
        { id: 'first', prompt: 'Use $INPUTS.x' },
        { id: 'last', bash: 'true', depends_on: ['first'] },
      ];
      const files = {
        'block.yaml': block(nodes, { inputs: { x: { default: '$a.output' } } }),
        'parent.yaml': yaml([a, { id: 'inc', include: 'block' }]),
      };
      expect(await errorOf(files)).toBe(
        "Node 'first' inside included workflow 'block' field 'prompt' references '$a.output', which is not an upstream dependency — add 'a' to 'inc'.depends_on so its output is produced first"
      );
    });
  });
});

describe('a variable Archon no longer fills (#8977)', () => {
  const getRoot = useTempWorkflowRoot();
  const yaml = (name: string, nodes: unknown[], extra: Record<string, unknown> = {}): string =>
    JSON.stringify({ name, description: 'Retired variables', nodes, ...extra });
  const refused = (subject: string, name = 'CONTEXT'): string =>
    `${subject} names '$${name}', which Archon no longer fills; declare a workflow input and use '$INPUTS.<name>' instead`;
  const prompt = 'Fix this: $CONTEXT';

  it('refuses only the workflows that name one, wherever Archon fills the text', async () => {
    const root = getRoot();
    await mkdir(join(root, '.archon', 'commands'), { recursive: true });
    await writeFile(join(root, '.archon', 'commands', 'plan.md'), prompt);
    const loop = { until_bash: 'true', max_iterations: 1 };
    const { workflows, errors } = await discoverFiles(root, {
      'prompt.yaml': yaml('prompt', [{ id: 'fix', prompt }]),
      'external.yaml': yaml('external', [{ id: 'fix', prompt: 'See $EXTERNAL_CONTEXT' }]),
      'issue.yaml': yaml('issue', [{ id: 'fix', prompt: 'See $ISSUE_CONTEXT' }]),
      'command.yaml': yaml('command', [{ id: 'fix', command: 'plan' }]),
      'loop.yaml': yaml('loop', [{ id: 'fix', loop: { command: 'plan', ...loop } }]),
      'body.yaml': yaml('body', [
        { id: 'group', loop_group: { nodes: [{ id: 'fix', prompt }], ...loop } },
      ]),
      'include.yaml': yaml('include', [{ id: 'inc', include: 'fine', with: { x: '$CONTEXT' } }]),
      'fine.yaml': yaml('fine', [{ id: 'fix', prompt: 'Fix $INPUTS.x' }], {
        inputs: { x: { default: '' } },
      }),
    });
    expect(Object.fromEntries(errors.map(({ filename, error }) => [filename, error]))).toEqual({
      'prompt.yaml': refused("Node 'fix' field 'prompt'"),
      'external.yaml': refused("Node 'fix' field 'prompt'", 'EXTERNAL_CONTEXT'),
      'issue.yaml': refused("Node 'fix' field 'prompt'", 'ISSUE_CONTEXT'),
      'command.yaml': refused("Node 'fix' field 'command plan.md'"),
      'loop.yaml': refused("Node 'fix' field 'loop.command plan.md'"),
      'body.yaml': `loop_group 'group' body: ${refused("Node 'fix' field 'prompt'")}`,
      'include.yaml': refused("Include 'inc' of workflow 'fine' field 'with.x'"),
    });
    expect(workflows.map(({ workflow }) => workflow.name)).toEqual(['fine']);
    // A run that started before the rule continues on the graph it has.
    const admitted = await discoverWorkflows(root, { loadDefaults: false, admittedRun: true });
    expect(admitted.errors).toEqual([]);
  });

  it('loads a longer name, a node of that name, and code that has its own variable', () => {
    parseWorkflowYaml(
      yaml('own', [
        { id: 'CONTEXT', bash: 'CONTEXT=mine; echo "$CONTEXT"' },
        { id: 'py', runtime: 'uv', script: 'print("$ISSUE_CONTEXT")' },
        { id: 'loop', loop: { prompt: 'go', until_bash: 'test "$CONTEXT"', max_iterations: 1 } },
        {
          id: 'read',
          prompt: 'Use $CONTEXT_FILE, $ISSUE_CONTEXT_ID and $CONTEXT.output',
          depends_on: ['CONTEXT'],
        },
      ])
    );
  });
});
