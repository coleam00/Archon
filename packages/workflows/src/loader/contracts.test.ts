// @archon-test-isolated
import { describe, it, expect } from 'bun:test';
import { isAgentNode, isLoopGroupNode, workflowDefinitionSchema, type DagNode } from '../schemas';
import { withEngineResultSchemas } from '../completed-asks';
import { parseWorkflow, type ParseResult } from '../loader';
import { resolveWorkflow } from '../graph-plan';
import { findPreparedStrictSchemaIssues } from '@archon/provider-contract';
import { itemAsksJsonSchema, parseItemAsks, storedItemAskSchema } from '../schemas/item-ask';
import { itemWaitsJsonSchema, parseItemWaits } from '../schemas/item-wait';
import { validateWorkflowResultContract } from './contracts';
import { validateStructuredOutput } from '../structured-output';

// ---------------------------------------------------------------------------
// The result contract: returns: { node, outcome } (#2618, #5660)
// ---------------------------------------------------------------------------

describe('workflow result contract: returns.outcome', () => {
  const parseOutcomeWorkflow = (
    declaration: string,
    outputFormat = `
    output_format:
      type: object
      properties:
        green:
          type: boolean
      required: [green]`
  ): ReturnType<typeof parseWorkflow> =>
    parseWorkflow(
      `
name: authored-outcome
description: independently reports the authored verdict
${declaration}
nodes:
  - id: result
    prompt: report the verdict${outputFormat}
`,
      'authored-outcome.yaml'
    );

  it('accepts a trimmed field naming a required boolean on the selected return node', () => {
    const { workflow, error } = parseOutcomeWorkflow(
      'returns: { node: result, outcome: "  green  " }'
    );

    expect(error).toBeNull();
    expect(workflow?.returns).toBe('result');
    expect(workflow?.result).toEqual({ outcome: 'green' });
  });

  it('loads the shorthand and the object form without an outcome the same', () => {
    const shorthand = parseOutcomeWorkflow('returns: result');
    const object = parseOutcomeWorkflow('returns: { node: result }');

    expect(shorthand.error).toBeNull();
    expect(object.workflow).toEqual(shorthand.workflow);
    expect(object.workflow?.result).toBeUndefined();
  });

  it('accepts a required string property with an enum', () => {
    const { workflow, error } = parseOutcomeWorkflow(
      'returns: { node: result, outcome: stage }',
      `
    output_format:
      type: object
      properties:
        stage: { type: string, enum: [built, stop] }
      required: [stage]`
    );

    expect(error).toBeNull();
    expect(workflow?.result).toEqual({ outcome: 'stage' });
  });

  it('keeps the declaration through the published workflow schema', () => {
    const parsed = workflowDefinitionSchema.parse({
      name: 'authored-outcome',
      description: 'independently reports the authored verdict',
      nodes: [{ id: 'result', bash: 'true' }],
      returns: 'result',
      result: { outcome: 'green' },
    });

    expect(parsed.result).toEqual({ outcome: 'green' });
  });

  it('does not take the declaration from an authored result: key', () => {
    const { workflow, warnings } = parseOutcomeWorkflow(
      'returns: result\nresult: { outcome: green }'
    );

    expect(workflow?.result).toBeUndefined();
    expect(warnings?.join('\n')).toContain("'result'");
  });

  it.each([
    ['a string with no enum', '{ type: string }'],
    ['an enum of non-strings', '{ type: string, enum: [1, 2] }'],
  ])('refuses an outcome declared as %s', (_label, property) => {
    const { workflow, error } = parseOutcomeWorkflow(
      'returns: { node: result, outcome: stage }',
      `
    output_format:
      type: object
      properties:
        stage: ${property}
      required: [stage]`
    );

    expect(workflow).toBeNull();
    expect(error?.error).toContain('type: string with a non-empty enum of strings');
  });

  it('refuses an outcome enum with an empty-string member, naming workflow and node', () => {
    const { workflow, error } = parseOutcomeWorkflow(
      'returns: { node: result, outcome: stage }',
      `
    output_format:
      type: object
      properties:
        stage: { type: string, enum: ['', built] }
      required: [stage]`
    );

    expect(workflow).toBeNull();
    expect(error?.error).toContain("'authored-outcome'");
    expect(error?.error).toContain("node 'result'");
    expect(error?.error).toContain('empty string');
  });

  it('refuses the removed outcome_field, naming the declaration that replaces it', () => {
    const { workflow, error } = parseOutcomeWorkflow('returns: result\noutcome_field: green');

    expect(workflow).toBeNull();
    expect(error?.error).toContain("'outcome_field:' has been removed");
    expect(error?.error).toContain('returns: { node: <id>, outcome: <field> }');
  });

  for (const keyword of ['allOf', 'anyOf', 'oneOf']) {
    for (const selector of ['loop', 'outcome']) {
      const parseSelected = (output_format: Record<string, unknown>, field = 'done') =>
        parseWorkflow(
          Bun.YAML.stringify({
            name: 'composed-selector',
            description: 'Composed boolean selector contract',
            ...(selector === 'outcome' ? { returns: { node: 'result', outcome: field } } : {}),
            nodes: [
              {
                id: 'result',
                ...(selector === 'loop'
                  ? { loop: { prompt: 'work', until_field: field, max_iterations: 2 } }
                  : { prompt: 'work' }),
                output_format,
              },
            ],
          }),
          'composed-selector.yaml'
        );
      const branch = {
        type: 'object',
        properties: { done: { type: 'boolean' } },
        required: ['done'],
      };
      it(`accepts required ${keyword} booleans for ${selector} selectors`, () => {
        for (const schema of [
          { [keyword]: [branch] },
          { type: 'object', properties: branch.properties, [keyword]: [{ required: ['done'] }] },
          {
            [keyword]: [
              { ...branch, properties: { done: { type: 'boolean', const: true } } },
              { ...branch, properties: { done: { type: 'boolean', const: false } } },
            ],
          },
          { allOf: [{ type: 'object', required: ['done'] }, { properties: branch.properties }] },
          { type: 'object', required: ['done'], [keyword]: [{ properties: branch.properties }] },
          {
            allOf: [
              { type: 'object' },
              { [keyword]: [{ properties: branch.properties, required: ['done'] }] },
            ],
          },
          {
            type: 'object',
            properties: { done: { [keyword]: [{ type: 'boolean' }] } },
            required: ['done'],
          },
        ]) {
          expect(parseSelected(schema).error).toBeNull();
        }
      });
      it(`handles boolean-schema branches in ${keyword} ${selector} selectors`, () => {
        const neutral = keyword === 'allOf';
        for (const schema of [
          { [keyword]: [branch, neutral] },
          {
            type: 'object',
            properties: branch.properties,
            [keyword]: [{ required: ['done'] }, neutral],
          },
          {
            type: 'object',
            required: ['done'],
            properties: { done: { [keyword]: [{ type: 'boolean' }, neutral] } },
          },
        ]) {
          expect(parseSelected(schema).error).toBeNull();
        }
      });
      if (keyword !== 'allOf') {
        it(`rejects unconstrained and union-typed ${keyword} ${selector} alternatives`, () => {
          for (const property of [{}, { type: ['boolean', 'string'] }]) {
            for (const schema of [
              { [keyword]: [branch, { ...branch, properties: { done: property } }] },
              { ...branch, properties: { done: { [keyword]: [{ type: 'boolean' }, property] } } },
              { allOf: [{ [keyword]: [branch, { ...branch, properties: { done: property } }] }] },
            ]) {
              const result = parseSelected(schema);
              expect(result.workflow).toBeNull();
              expect(result.error?.error).toContain('boolean');
            }
          }
          expect(parseSelected({ [keyword]: [branch, true] }).workflow).toBeNull();
          expect(parseSelected({ allOf: [branch, { [keyword]: [true, false] }] }).error).toBeNull();
        });
      }
      it(`rejects ${keyword} ${selector} selectors with type arrays excluding boolean`, () => {
        for (const type of [['string'], ['string', 'null']]) {
          for (const schema of [
            { ...branch, properties: { done: { type } }, [keyword]: [{}] },
            { [keyword]: [{ ...branch, properties: { done: { type } } }] },
            { ...branch, properties: { done: { [keyword]: [{ type }] } } },
          ]) {
            const result = parseSelected(schema);
            expect(result.workflow).toBeNull();
            expect(result.error?.error).toContain('boolean');
          }
        }
      });
      if (selector === 'loop' && keyword === 'allOf') {
        it('preserves plain type arrays and allOf type arrays that permit booleans', () => {
          for (const type of [['string'], ['boolean'], ['boolean', 'string']]) {
            expect(parseSelected({ ...branch, properties: { done: { type } } }).error).toBeNull();
          }
          for (const type of [['boolean'], ['boolean', 'string']]) {
            for (const schema of [
              { ...branch, properties: { done: { type } }, allOf: [{}] },
              { allOf: [{ ...branch, properties: { done: { type } } }] },
              { ...branch, properties: { done: { allOf: [{ type }] } } },
            ]) {
              expect(parseSelected(schema).error).toBeNull();
            }
          }
        });
      }
      it(`rejects optional, undeclared and non-boolean ${keyword} ${selector} selectors`, () => {
        const rejected: [Record<string, unknown>, string, string][] = [
          [{ [keyword]: [{ ...branch, required: [] }] }, 'done', 'required'],
          [{ [keyword]: [branch] }, 'missing', 'not declared'],
          [
            { [keyword]: [{ ...branch, properties: { done: { type: 'string' } } }] },
            'done',
            'boolean',
          ],
        ];
        if (keyword !== 'allOf') {
          rejected.push(
            [
              { [keyword]: [branch, { type: 'string' }] },
              'done',
              selector === 'outcome' ? 'object' : 'required',
            ],
            [{ [keyword]: [branch, { ...branch, required: [] }] }, 'done', 'required'],
            [
              { [keyword]: [branch, { ...branch, properties: { done: { type: 'string' } } }] },
              'done',
              'boolean',
            ]
          );
        }
        for (const [schema, field, message] of rejected) {
          const result = parseSelected(schema, field);
          expect(result.workflow).toBeNull();
          expect(result.error?.error).toContain(message);
        }
      });
    }
  }

  it.each([
    ['a blank outcome', 'returns: { node: result, outcome: "   " }'],
    ['a non-string outcome', 'returns: { node: result, outcome: { field: green } }'],
    ['no node', 'returns: { outcome: green }'],
    ['an unknown key', 'returns: { node: result, noticed: noticed }'],
  ])('refuses returns with %s instead of silently dropping it', (_label, declaration) => {
    const { workflow, error } = parseOutcomeWorkflow(declaration);

    expect(workflow).toBeNull();
    expect(error?.error).toContain("Invalid 'returns'");
  });

  it.each([
    ['no output_format', ''],
    [
      'undeclared property',
      `
    output_format:
      type: object
      properties:
        ready: { type: boolean }
      required: [ready]`,
    ],
    [
      'optional property',
      `
    output_format:
      type: object
      properties:
        green: { type: boolean }`,
    ],
    [
      'non-boolean property',
      `
    output_format:
      type: object
      properties:
        green: { type: string }
      required: [green]`,
    ],
    [
      'non-object root schema',
      `
    output_format:
      type: string
      properties:
        green: { type: boolean }
      required: [green]`,
    ],
  ])('rejects an outcome field with %s', (_label, outputFormat) => {
    const { workflow, error } = parseOutcomeWorkflow(
      'returns: { node: result, outcome: green }',
      outputFormat
    );

    expect(workflow).toBeNull();
    expect(error?.errorType).toBe('validation_error');
    expect(error?.error).toContain('returns.outcome');
  });

  it('rejects a fan-out workflow node because its runtime output is an aggregate array', () => {
    const { workflow, error } = parseWorkflow(
      `
name: fan-out-outcome
description: invalid direct outcome over child aggregates
returns: { node: work, outcome: green }
nodes:
  - id: plan
    prompt: emit tasks
    output_format:
      type: object
      properties:
        tasks:
          type: array
          items: { type: string }
      required: [tasks]
  - id: work
    workflow: child-workflow
    depends_on: [plan]
    fan_out:
      items: "$plan.output.tasks"
`,
      'fan-out-outcome.yaml'
    );

    expect(workflow).toBeNull();
    expect(error?.error).toContain('fan-out workflow node');
    expect(error?.error).toContain('collector node');
  });

  it('rejects a composed fan-out node because its runtime output is an aggregate array', () => {
    const { workflow, error } = parseWorkflow(
      `
name: compose-fan-out-outcome
description: invalid direct outcome over an in-parent instance aggregate
returns: { node: fan, outcome: green }
nodes:
  - id: fan
    include: some-block
    fan_out:
      items: "['a']"
      as: item
    output_format:
      type: object
      properties:
        green: { type: boolean }
      required: [green]
`,
      'compose-fan-out-outcome.yaml'
    );

    expect(workflow).toBeNull();
    expect(error?.error).toContain('composed fan-out node');
    expect(error?.error).toContain('collector node');
  });

  it('rejects a loop_group because its declared output format is ignored at runtime', () => {
    const { workflow, error } = parseWorkflow(
      `
name: loop-group-outcome
description: invalid outcome over a raw loop group result
returns: { node: group, outcome: green }
nodes:
  - id: group
    output_format:
      type: object
      properties:
        green: { type: boolean }
      required: [green]
    loop_group:
      until_bash: 'true'
      max_iterations: 2
      nodes:
        - id: author
          prompt: author a result
`,
      'loop-group-outcome.yaml'
    );

    expect(workflow).toBeNull();
    expect(error?.error).toContain('loop_group');
    expect(error?.error).toContain('raw text');
    expect(error?.error).toContain('collector node');
  });
});

describe('workflow result contract: returns.asks', () => {
  const parseAsks = (
    declaration: string,
    node = `
  - id: decide
    prompt: decide
    output_format:
      type: object
      properties:
        summary: { type: string }`
  ): ParseResult =>
    parseWorkflow(
      `
name: leaves-asks
description: leaves decisions for an operator
${declaration}
nodes:${node}
`,
      'leaves-asks.yaml'
    );

  it('loads a declared asks property, which the engine adds to the returns node when resolved', () => {
    const { workflow, error } = parseAsks('returns: { node: decide, asks: asks }');
    expect(error).toBeNull();
    expect(workflow?.result).toEqual({ asks: 'asks' });
    if (workflow === null) throw new Error('Expected the workflow to load');
    const resolved = resolveWorkflow(workflow);
    const node = resolved.nodes.find(candidate => candidate.id === 'decide');
    expect(node?.output_format?.properties).toEqual({
      summary: { type: 'string' },
      asks: itemAsksJsonSchema(),
    });
    // The resolved workflow passes the contract again, as dispatch checks it.
    expect(validateWorkflowResultContract(resolved)).toBeNull();
    // The loaded definition is left as authored.
    const authored = workflow.nodes[0];
    const authoredFormat = authored && 'output_format' in authored ? authored.output_format : {};
    expect(Object.keys(authoredFormat?.properties ?? {})).toEqual(['summary']);
  });

  it('takes an ask with a null recommendation, and its schema stays strict-mode ready', () => {
    const ask = {
      question: 'Which way?',
      context: 'Nothing settles it.',
      options: [
        { id: 'drop', does: 'Drops it.', cost: 'The work is lost.' },
        { id: 'reshape', does: 'Plans it again.', cost: 'A round.' },
      ],
      recommendation: null,
      artifacts: [],
    };
    expect(parseItemAsks([ask])).toEqual({ asks: [ask] });
    expect(parseItemAsks([{ ...ask, recommendation: { option: 'keep', why: 'x' } }])).toEqual({
      problem: "[0].recommendation.option names 'keep', which is not one of the ask's options",
    });
    expect(findPreparedStrictSchemaIssues(itemAsksJsonSchema())).toEqual([]);
  });

  it('opens an ask that recommends no option with no recommendation and the reason beside it', () => {
    const ask = {
      question: 'Which way?',
      context: 'Nothing settles it.',
      options: [
        { id: 'drop', does: 'Drops it.', cost: 'The work is lost.' },
        { id: 'reshape', does: 'Plans it again.', cost: 'A round.' },
      ],
      recommendation: { option: null, why: 'Only you can weigh the deadline.' },
      artifacts: [],
    };
    // Stored with `recommendation: null`, so a binary that reads a recommendation as always
    // naming an option still reads the ask, and the reason in its own key.
    const opened = { ...ask, recommendation: null, no_recommendation: ask.recommendation.why };
    expect(parseItemAsks([ask])).toEqual({ asks: [opened] });
    expect(storedItemAskSchema.safeParse(opened).success).toBe(true);
  });

  it('refuses a property the author declared under the asks name', () => {
    const node = `
  - id: decide
    prompt: decide
    output_format:
      type: object
      properties:
        asks: { type: array }`;
    const { error } = parseAsks('returns: { node: decide, asks: asks }', node);
    if (error === null) throw new Error('Expected a conflicting asks property');
    expect(error.error).toContain("returns.asks: 'asks' on node 'decide'");
    expect(error.error).toContain('the engine defines this property');

    // In-memory callers can supply the result contract after parsing. Dispatch must
    // see the same conflict even though the workflow has been resolved.
    const { workflow: plain } = parseAsks('returns: decide', node);
    if (plain === null) throw new Error('Expected the workflow to load');
    const resolved = resolveWorkflow({ ...plain, result: { asks: 'asks' } });
    expect(validateWorkflowResultContract(resolved)).toBe(error.error);
  });

  it('refuses a returns node with no output_format', () => {
    const { error } = parseAsks(
      'returns: { node: decide, asks: asks }',
      `
  - id: decide
    prompt: decide`
    );
    expect(error?.error).toContain("returns.asks: 'asks' needs node 'decide'");
    expect(error?.error).toContain('an output_format the engine enforces');
  });

  it('refuses asks naming the outcome property', () => {
    const { error } = parseAsks(
      'returns: { node: decide, outcome: green, asks: green }',
      `
  - id: decide
    prompt: decide
    output_format:
      type: object
      properties:
        green: { type: boolean }
      required: [green]`
    );
    expect(error?.error).toContain(
      "returns.asks: 'green' names the same property as returns.outcome"
    );
  });

  it('refuses a loop_group returns node, as returns.outcome does', () => {
    const { error } = parseAsks(
      'returns: { node: group, asks: asks }',
      `
  - id: group
    output_format:
      type: object
      properties: {}
    loop_group:
      until_bash: 'true'
      max_iterations: 2
      nodes:
        - id: author
          prompt: author a result`
    );
    expect(error?.error).toContain("returns.asks: 'asks' cannot select loop_group node 'group'");
  });
});

describe('display: is no part of the result contract', () => {
  it('passes a definition whose display names an outcome it cannot take, as dispatch checks it', () => {
    const { workflow, error } = parseWorkflow(
      `
name: decides
description: decides
returns: { node: decide, outcome: outcome }
nodes:
  - id: decide
    bash: echo '{"outcome":"go"}'
    output_format:
      type: object
      properties: { outcome: { type: string, enum: [go, stop] } }
      required: [outcome]
`,
      'decides.yaml'
    );
    expect(error).toBeNull();
    if (workflow === null) throw new Error('Expected the workflow to load');
    // Built by hand, past the loader that drops stale words: words never refuse a run.
    const stale = resolveWorkflow({
      ...workflow,
      display: {
        label: 'Decides',
        outcomes: { gone: { label: 'Gone' } },
        phases: [
          {
            label: 'P',
            cards: [{ title: 'A', text: 'a', icon: 'send', kind: 'script', covers: ['nope'] }],
          },
        ],
      },
    });
    expect(validateWorkflowResultContract(stale)).toBeNull();
  });
});

describe('workflow result contract: returns.options', () => {
  it('loads labelled options; the label stays out of the schema the model writes to', () => {
    const { workflow, error } = parse(`{ node: decide, asks: asks, options: [
      { id: send-back, label: sent back, does: The builder continues., cost: A round. },
      { id: take-as-is, does: The change goes on as it is., cost: Nothing more is built. }
    ] }`);
    expect(error).toBeNull();
    if (workflow === null) throw new Error('Expected the workflow to load');
    const declared = workflow.result?.options ?? [];
    expect(declared[0]?.label).toBe('sent back');
    const resolved = resolveWorkflow(workflow);
    expect(validateWorkflowResultContract(resolved)).toBeNull();
    expect(itemAsksJsonSchema({ options: declared })).toEqual(
      itemAsksJsonSchema({ options: declared.map(({ label: _label, ...option }) => option) })
    );
  });

  const OPTIONS = `[
      { id: send-back, does: The builder continues., cost: A round. },
      { id: take-as-is, does: The change goes on as it is., cost: Nothing more is built. }
    ]`;
  const parse = (returns: string): ParseResult =>
    parseWorkflow(
      `
name: declares-options
description: every ask offers the same options
returns: ${returns}
nodes:
  - id: decide
    prompt: decide
    output_format:
      type: object
      properties:
        summary: { type: string }
`,
      'declares-options.yaml'
    );
  const ask = {
    question: 'Which way?',
    context: 'Nothing settles it.',
    recommendation: { option: 'take-as-is', why: 'It is done.' },
    artifacts: [],
  };

  it('gives the agent a schema with no options and a recommendation limited to the declared ids', () => {
    const { workflow, error } = parse(`{ node: decide, asks: asks, options: ${OPTIONS} }`);
    expect(error).toBeNull();
    if (workflow === null) throw new Error('Expected the workflow to load');
    const declared = workflow.result?.options ?? [];
    expect(declared.map(option => option.id)).toEqual(['send-back', 'take-as-is']);
    const resolved = resolveWorkflow(workflow);
    expect(validateWorkflowResultContract(resolved)).toBeNull();
    const schema = resolved.nodes.find(node => node.id === 'decide')?.output_format;
    if (schema === undefined) throw new Error('Expected an output_format');
    expect(findPreparedStrictSchemaIssues(itemAsksJsonSchema({ options: declared }))).toEqual([]);

    const check = (asks: unknown[]) => validateStructuredOutput({ summary: 's', asks }, schema);
    const errors = (asks: unknown[]) => {
      const result = check(asks);
      return result.valid ? [] : result.errors;
    };
    expect(check([ask])).toEqual({ valid: true });
    expect(check([{ ...ask, recommendation: null }])).toEqual({ valid: true });
    // Both refusals name the declared ids, so a retry can correct the output. Options the
    // writer added are refused whether the recommendation is valid or null.
    const namesDeclaredIds = expect.stringMatching(/^\/asks\/0.*send-back.*take-as-is/);
    expect(errors([{ ...ask, recommendation: { option: 'drop', why: 'x' } }])).toContainEqual(
      namesDeclaredIds
    );
    for (const recommendation of [ask.recommendation, null])
      expect(errors([{ ...ask, recommendation, options: declared }])).toEqual([namesDeclaredIds]);

    // At run end each ask gets the declared options, with does and cost from the YAML.
    expect(parseItemAsks([ask], { options: declared })).toEqual({
      asks: [{ ...ask, options: declared }],
    });
  });

  it('names each ask from the declared list, and closes `other`, in the schema the model gets', () => {
    const { workflow, error } = parse(
      `{ node: decide, asks: asks, names: [route, scope], options: ${OPTIONS}, other: false }`
    );
    expect(error).toBeNull();
    if (workflow?.result === undefined) throw new Error('Expected the workflow to load');
    const declaration = workflow.result;
    const resolved = resolveWorkflow(workflow);
    expect(validateWorkflowResultContract(resolved)).toBeNull();
    const schema = resolved.nodes.find(node => node.id === 'decide')?.output_format;
    if (schema === undefined) throw new Error('Expected an output_format');
    expect(schema.properties).toHaveProperty('asks', itemAsksJsonSchema(declaration));
    for (const { names, options, other } of [
      declaration,
      { ...declaration, names: undefined },
      { names: declaration.names },
      { names: true as const },
    ])
      expect(findPreparedStrictSchemaIssues(itemAsksJsonSchema({ names, options, other }))).toEqual(
        []
      );
    // The model is not told that an operator may say something else, or may answer `other`.
    const openText = 'or saying what to do instead';
    expect(JSON.stringify(schema)).not.toContain(openText);
    expect(JSON.stringify(schema)).toContain('and no other answer');
    expect(JSON.stringify(itemAsksJsonSchema({ ...declaration, other: true }))).toContain(openText);

    const valid = (asks: unknown[]) =>
      validateStructuredOutput({ summary: 's', asks }, schema).valid;
    const named = { ...ask, name: 'route' };
    expect(valid([named])).toBe(true);
    expect(valid([named, named])).toBe(false);
    expect(valid([{ ...ask, name: null }])).toBe(true);
    expect(valid([{ ...ask, name: 'budget' }])).toBe(false);
    expect(valid([ask])).toBe(false);

    // The opened ask carries both facts; two decisions no name covers are both kept.
    const { options = [] } = declaration;
    const opened = parseItemAsks(
      [
        { ...ask, name: 'route' },
        { ...ask, name: null },
        { ...ask, name: null },
      ],
      declaration
    );
    const unnamed = { ...ask, options, other: false as const };
    expect(opened).toEqual({ asks: [{ ...unnamed, name: 'route' }, unnamed, unnamed] });
    if ('problem' in opened) throw new Error(opened.problem);
    expect(storedItemAskSchema.parse(opened.asks[0])).toEqual(opened.asks[0]);
  });

  it('takes a name the run chooses with `names: true`: one line of text, or null', () => {
    const { workflow, error } = parse('{ node: decide, asks: asks, names: true }');
    expect(error).toBeNull();
    if (workflow === null) throw new Error('Expected the workflow to load');
    const schema = resolveWorkflow(workflow).nodes.find(
      node => node.id === 'decide'
    )?.output_format;
    if (schema === undefined) throw new Error('Expected an output_format');
    const asked = (name: unknown) => ({
      ...ask,
      options: [
        { id: 'send-back', does: 'd', cost: 'c' },
        { id: 'take-as-is', does: 'd', cost: 'c' },
      ],
      name,
    });
    const long = 'a'.repeat(200);
    for (const [name, ok] of [
      ['@scope/pkg', true],
      [long, true],
      [null, true],
      [`${long}a`, false],
      ['', false],
      ['  ', false],
      ['two\nlines', false],
    ] as const) {
      // The node's own output is refused, so an agent is asked again, and so is the parse.
      const written = { summary: 's', asks: [asked(name)] };
      expect([name, validateStructuredOutput(written, schema).valid]).toEqual([name, ok]);
      expect([name, 'asks' in parseItemAsks([asked(name)], { names: true })]).toEqual([name, ok]);
    }
    expect(parseItemAsks([asked('@scope/pkg'), asked('@scope/pkg')], { names: true })).toEqual({
      problem: "[1].name '@scope/pkg' is already the name of another ask; each name is used once",
    });
  });

  it('refuses two asks with one name, naming it', () => {
    const named = { ...ask, name: 'route' };
    const options = [
      { id: 'send-back', does: 'd', cost: 'c' },
      { id: 'take-as-is', does: 'd', cost: 'c' },
    ];
    expect(parseItemAsks([named, named], { names: ['route'], options })).toEqual({
      problem: "[1].name 'route' is already the name of another ask; each name is used once",
    });
  });

  it.each([
    ['names without asks', '{ node: decide, names: [route] }', 'returns.names'],
    ['a name twice', '{ node: decide, asks: asks, names: [route, route] }', "'route'"],
    ['no names', '{ node: decide, asks: asks, names: [] }', 'names'],
    ['names: false', '{ node: decide, asks: asks, names: false }', 'names'],
    ['other without options', '{ node: decide, asks: asks, other: false }', 'returns.other'],
  ])('refuses %s', (_case, returns, named) => {
    const { workflow, error } = parse(returns);
    expect(workflow).toBeNull();
    expect(error?.error).toContain(named);
  });

  it.each([
    ['without asks', `{ node: decide, options: ${OPTIONS} }`],
    ['with one option', '{ node: decide, asks: asks, options: [{ id: land, does: d, cost: c }] }'],
    [
      'with an id twice',
      '{ node: decide, asks: asks, options: [{ id: land, does: d, cost: c }, { id: land, does: d, cost: c }] }',
    ],
    [
      'with the reserved other',
      '{ node: decide, asks: asks, options: [{ id: land, does: d, cost: c }, { id: other, does: d, cost: c }] }',
    ],
    [
      'with an option missing its cost',
      '{ node: decide, asks: asks, options: [{ id: land, does: d }, { id: drop, does: d, cost: c }] }',
    ],
  ])('refuses options %s', (_case, returns) => {
    // The same workflow loads with a valid set (the test above), so the options are why.
    const { workflow, error } = parse(returns);
    expect(workflow).toBeNull();
    expect(error).not.toBeNull();
  });
});

describe('node asks: true', () => {
  const parse = (nodes: string, returns = `{ node: end, asks: asks, options: ${OPTIONS} }`) =>
    parseWorkflow(
      `
name: judges-early
description: an earlier node judges, the returns node passes its asks on
returns: ${returns}
nodes:${nodes}
  - id: end
    prompt: pass the asks on
    depends_on: [verdict]
    output_format:
      type: object
      properties:
        summary: { type: string }
`,
      'judges-early.yaml'
    );
  const options = [
    { id: 'send-back', does: 'The builder continues.', cost: 'A round.' },
    { id: 'take-as-is', does: 'The change goes on as it is.', cost: 'Nothing more is built.' },
  ];
  const OPTIONS = JSON.stringify(options);
  const VERDICT = `
  - id: verdict
    prompt: judge
    asks: true
    output_format:
      type: object
      properties:
        verdict: { type: string }
      required: [verdict]`;
  const ask = {
    question: 'Which way?',
    context: 'Nothing settles it.',
    recommendation: { option: 'take-as-is', why: 'It is done.' },
    artifacts: [],
  };
  const other = { id: 'other', does: 'Specify a choice.', cost: 'Extra input.' };

  const dynamicWorkflow = (field = 'asks') => {
    const { workflow } = parse(VERDICT, `{ node: end, asks: "${field}" }`);
    if (workflow === null) throw new Error('Expected the workflow to load');
    return resolveWorkflow(workflow);
  };

  it('identifies the reserved option in both returns.asks and an earlier asks: true node', () => {
    const resolved = dynamicWorkflow('follow/ups~draft');
    expect(withEngineResultSchemas(resolved)).toBe(resolved);
    for (const [id, field, pointer] of [
      ['verdict', 'asks', '/asks'],
      ['end', 'follow/ups~draft', '/follow~1ups~0draft'],
    ] as const) {
      const schema = resolved.nodes.find(node => node.id === id)?.output_format;
      if (!schema) throw new Error('Expected an output_format');
      const check = (asks: unknown[]) =>
        validateStructuredOutput({ verdict: 'v', [field]: asks }, schema);
      expect(check([]).valid).toBe(true);
      expect(check([{ ...ask, options }]).valid).toBe(true);
      expect(check([{ ...ask, options: [...options, other] }])).toMatchObject({
        valid: false,
        errors: [expect.stringContaining(`${pointer}/0/options/2/id: 'other'`)],
      });
    }
  });

  it('rejects too few choices, duplicate IDs and missing recommendation targets', () => {
    const schema = dynamicWorkflow().nodes.find(node => node.id === 'end')?.output_format;
    if (!schema) throw new Error('Expected an output_format');
    const check = (choices: unknown[]) =>
      validateStructuredOutput({ asks: [{ ...ask, options: choices }] }, schema);
    expect(check(options).valid).toBe(true);
    expect(check(options.slice(1)).valid).toBe(false);
    expect(check([...options, options[0]]).valid).toBe(false);
    expect(check([options[0], { ...options[1], id: 'drop' }]).valid).toBe(false);
    expect(check([options[0], options[0]])).toEqual({
      valid: false,
      errors: [
        expect.stringContaining('/asks/0/options/1/id'),
        expect.stringContaining('/asks/0/recommendation/option'),
      ],
    });
  });

  it('keeps ask checks local to the declaring workflow in either JSON Schema cache order', () => {
    const value = { asks: [{ ...ask, options: [...options, other] }] };
    const end = dynamicWorkflow().nodes.find(node => node.id === 'end')!;
    const check = (schema: Record<string, unknown>) =>
      validateStructuredOutput(value, schema).valid;
    // Different titles give each order its own cache entry.
    for (const title of ['authored first', 'engine first']) {
      const engine = { ...end.output_format, title };
      const authored = structuredClone(engine);
      if (title === 'authored first')
        expect([check(authored), check(engine)]).toEqual([true, false]);
      else expect([check(engine), check(authored)]).toEqual([false, true]);

      const restored = withEngineResultSchemas({
        returns: 'end',
        result: { asks: 'asks' },
        nodes: [{ ...end, output_format: authored }],
      });
      expect(check(restored.nodes[0]!.output_format)).toBe(false);
    }
  });

  it('gives the node a required asks property limited to the declared options', () => {
    const { workflow, error } = parse(VERDICT);
    expect(error).toBeNull();
    if (workflow === null) throw new Error('Expected the workflow to load');
    const declared = workflow.result?.options ?? [];
    const resolved = resolveWorkflow(workflow);
    expect(validateWorkflowResultContract(resolved)).toBeNull();
    const schema = resolved.nodes.find(node => node.id === 'verdict')?.output_format;
    if (schema === undefined) throw new Error('Expected an output_format');
    expect(schema.properties).toEqual({
      verdict: { type: 'string' },
      asks: itemAsksJsonSchema({ options: declared }),
    });
    expect(schema.required).toEqual(['verdict', 'asks']);

    // The node's own output is refused when it recommends an option the workflow does not
    // declare or writes options of its own, before any script reads it.
    const check = (asks: unknown[]) => validateStructuredOutput({ verdict: 'v', asks }, schema);
    expect(check([ask])).toEqual({ valid: true });
    expect(check([]).valid).toBe(true);
    expect(check([{ ...ask, recommendation: { option: 'drop', why: 'x' } }]).valid).toBe(false);
    expect(check([{ ...ask, options: declared }]).valid).toBe(false);
  });

  it('lets a later node read the asks the engine adds', () => {
    const { error } = parse(`${VERDICT}
  - id: relay
    bash: echo '$verdict.output.asks'
    depends_on: [verdict]`);
    expect(error).toBeNull();
  });

  it('gives a loop body node the schema too', () => {
    const { workflow, error } = parse(`
  - id: verdict
    loop_group:
      max_iterations: 2
      until_bash: 'true'
      nodes:${VERDICT.replace('id: verdict', 'id: judge').replaceAll('\n', '\n    ')}`);
    expect(error).toBeNull();
    if (workflow === null) throw new Error('Expected the workflow to load');
    const resolved = resolveWorkflow(workflow);
    const group = resolved.nodes.find(node => node.id === 'verdict');
    if (group === undefined || !isLoopGroupNode(group)) throw new Error('Expected the group');
    const body = group.loop_group.nodes.find(node => node.id === 'judge');
    expect(body?.output_format?.properties).toHaveProperty(
      'asks',
      itemAsksJsonSchema(workflow.result)
    );
  });

  it.each([
    ['omits asks', VERDICT.replace('\n    asks: true', '')],
    ['declares asks: false', VERDICT.replace('asks: true', 'asks: false')],
  ])(
    'gives no asks property to a node that %s, though the workflow declares options',
    (_case, nodes) => {
      const { workflow, error } = parse(nodes);
      expect(error).toBeNull();
      if (workflow === null) throw new Error('Expected the workflow to load');
      const verdict = resolveWorkflow(workflow).nodes.find(node => node.id === 'verdict');
      expect(verdict?.output_format).toEqual({
        type: 'object',
        properties: { verdict: { type: 'string' } },
        required: ['verdict'],
      });
      // With no returns.asks either, resolving changes nothing.
      const { workflow: plain } = parse(nodes, '{ node: end }');
      if (plain === null) throw new Error('Expected the workflow to load');
      expect(withEngineResultSchemas(plain)).toBe(plain);
    }
  );

  it('warns that asks: true on an include node is ignored', () => {
    const { workflow, warnings } = parse(`
  - id: verdict
    include: verdict-block
    asks: true`);
    if (workflow === null) throw new Error('Expected the workflow to load');
    expect(warnings).toContainEqual(expect.stringContaining("Node 'verdict': 'asks' is ignored"));
  });

  it.each([
    ['with no output_format', VERDICT.split('    output_format:')[0], undefined],
    [
      'with an authored asks property',
      VERDICT.replace('verdict: { type: string }', 'asks: { type: array }'),
      undefined,
    ],
    [
      'on a wait node',
      VERDICT.replace('prompt: judge', 'wait: { duration_ms: 1000 }').split(
        '    output_format:'
      )[0],
      undefined,
    ],
    [
      'on the returns node, which already writes returns.asks',
      VERDICT,
      `{ node: verdict, asks: asks, options: ${OPTIONS} }`,
    ],
  ])('refuses asks: true %s', (_case, nodes, returns) => {
    // The same workflow loads with a valid verdict node (above), so asks: true is why.
    const { workflow, error } = parse(nodes, returns);
    expect(workflow).toBeNull();
    expect(error?.error).toContain("Node 'verdict': asks: true");
  });
});

// ---------------------------------------------------------------------------
// Declared contract schemas compile at load time (#2453)
// ---------------------------------------------------------------------------

describe('workflow result contract: returns.waits', () => {
  const parse = (declaration: string, properties = 'summary: { type: string }'): ParseResult =>
    parseWorkflow(
      `
name: waits-outside
description: waits for checks on its change
${declaration}
nodes:
  - id: host
    prompt: read the change
    output_format:
      type: object
      properties:
        ${properties}
`,
      'waits-outside.yaml'
    );

  it('loads a declared waits property, which the engine adds beside the asks property', () => {
    const { workflow, error } = parse('returns: { node: host, asks: asks, waits: waits }');
    expect(error).toBeNull();
    expect(workflow?.result).toEqual({ asks: 'asks', waits: 'waits' });
    if (workflow === null) throw new Error('Expected the workflow to load');
    const resolved = resolveWorkflow(workflow);
    const node = resolved.nodes.find(candidate => candidate.id === 'host');
    if (node === undefined) throw new Error('Expected the host node');
    expect(node.output_format?.properties).toEqual({
      summary: { type: 'string' },
      asks: itemAsksJsonSchema(),
      waits: itemWaitsJsonSchema(node),
    });
    expect(node?.output_format?.required).toEqual(['asks', 'waits']);
    expect(validateWorkflowResultContract(resolved)).toBeNull();
  });

  it('takes a wait about a branch, in a form a strict provider accepts, and refuses it a subject', () => {
    const { workflow } = parse('returns: { node: host, waits: waits }');
    if (workflow === null) throw new Error('Expected the workflow to load');
    const node = resolveWorkflow(workflow).nodes.find(candidate => candidate.id === 'host');
    if (node === undefined) throw new Error('Expected the host node');
    expect(findPreparedStrictSchemaIssues(itemWaitsJsonSchema(node))).toEqual([]);
    const branch = {
      event: 'dev-green',
      about: { branch: 'dev' },
      subject: null,
      since_commit: 'a'.repeat(40),
      within_minutes: 90,
    };
    expect(parseItemWaits([branch])).toEqual({ waits: [branch] });
    expect(
      validateStructuredOutput({ summary: 's', waits: [branch] }, node.output_format ?? {})
    ).toEqual({
      valid: true,
    });
    expect(parseItemWaits([{ ...branch, subject: { kind: 'pr', number: 7 } }])).toEqual({
      problem:
        '[0].subject must be null for a wait about a branch: a branch names no issue or pull request',
    });
    expect(parseItemWaits([{ ...branch, about: { branch: 'dev', commit: 'x' } }])).toHaveProperty(
      'problem'
    );
    // Only a branch has commits to count from, and only a full id says which one.
    expect(parseItemWaits([{ ...branch, about: 'b'.repeat(40) }])).toEqual({
      problem: '[0].since_commit must be null for a wait that is not about a branch',
    });
    expect(parseItemWaits([{ ...branch, since_commit: 'a4128b47' }])).toHaveProperty('problem');
  });

  it('refuses an authored waits property and waits naming the asks property', () => {
    expect(
      parse('returns: { node: host, waits: waits }', 'waits: { type: array }').error?.error
    ).toContain("returns.waits: 'waits' on node 'host': the engine defines this property");
    expect(parse('returns: { node: host, asks: next, waits: next }').error?.error).toContain(
      "returns.waits: 'next' names the same property as returns.asks"
    );
  });
});

describe('workflow result contract: returns.ends, observes and returns.summary', () => {
  const parse = (
    declaration: string,
    properties = `stage: { type: string, enum: [approve, replan, landed] }
        why: { type: string }`,
    required = 'stage'
  ): ParseResult =>
    parseWorkflow(
      `
name: deliver
description: delivers a change
${declaration}
nodes:
  - id: result
    prompt: report
    output_format:
      type: object
      properties:
        ${properties}
      required: [${required}]
`,
      'deliver.yaml'
    );

  it('loads finishing outcomes of an enum and a declared string summary', () => {
    const { workflow, error } = parse(
      'returns: { node: result, outcome: stage, ends: [landed], summary: why }'
    );
    expect(error).toBeNull();
    expect(workflow?.result).toEqual({ outcome: 'stage', ends: ['landed'], summary: 'why' });
  });

  it('loads stated stops', () => {
    const { workflow, error } = parse(
      'returns: { node: result, outcome: stage, ends: [landed], stops: [replan] }'
    );
    expect(error).toBeNull();
    expect(workflow?.result).toEqual({ outcome: 'stage', ends: ['landed'], stops: ['replan'] });
  });

  it('loads observes: true on a workflow', () => {
    const { workflow, error } = parse('observes: true\nreturns: { node: result, outcome: stage }');
    expect(error).toBeNull();
    expect(workflow?.observes).toBe(true);
  });

  it('refuses returns.final, naming both declarations that replace it', () => {
    const message = parse('returns: { node: result, outcome: stage, final: [landed] }').error
      ?.error;
    expect(message).toContain('returns.final was removed');
    expect(message).toContain('returns.ends');
    expect(message).toContain('observes: true');
  });

  it('refuses an observing workflow that ends its item', () => {
    expect(
      parse('observes: true\nreturns: { node: result, outcome: stage, ends: [landed] }').error
        ?.error
    ).toContain('both observes: true and returns.ends');
    expect(
      parse('observes: true\nreturns: { node: result, outcome: stage, stops: [replan] }').error
        ?.error
    ).toContain('both observes: true and returns.stops');
  });

  it('takes the boolean form by its outcome names', () => {
    const { error } = parse(
      'returns: { node: result, outcome: green, ends: [succeeded] }',
      'green: { type: boolean }',
      'green'
    );
    expect(error).toBeNull();
  });

  it.each([
    ['a value the outcome cannot take', 'outcome: stage, ends: [merged]', "names 'merged'"],
    ['a value named twice', 'outcome: stage, ends: [landed, landed]', "'landed' twice"],
    ['ends without an outcome', 'ends: [landed]', 'needs returns.outcome'],
    ['a stop the outcome cannot take', 'outcome: stage, stops: [replann]', "names 'replann'"],
    [
      'an outcome that both finishes and stops the item',
      'outcome: stage, ends: [landed], stops: [landed]',
      'in both returns.ends and returns.stops',
    ],
    ['stops without an outcome', 'stops: [replan]', 'needs returns.outcome'],
    ['an unknown key', 'outcome: stage, stop: [replan]', 'stop'],
    ['an undeclared summary', 'outcome: stage, summary: reason', "returns.summary: 'reason'"],
    [
      'a summary that is not a string',
      'outcome: stage, summary: stage',
      "returns.summary: 'stage'",
    ],
  ])('refuses %s', (_, declaration, message) => {
    expect(parse(`returns: { node: result, ${declaration} }`).error?.error).toContain(message);
  });
});

describe('output_format compiles at load time (#2453)', () => {
  it('rejects output_format on a workflow: node, naming the child returns: node as the owner', () => {
    const { workflow, error } = parseWorkflow(
      `
name: caller-schema
description: the caller repeats a contract the child already owns
nodes:
  - id: sub
    workflow: child-workflow
    output_format:
      type: object
      properties:
        green: { type: boolean }
      required: [green]
`,
      'caller-schema.yaml'
    );

    expect(workflow).toBeNull();
    expect(error?.errorType).toBe('validation_error');
    expect(error?.error).toBe(
      "Node 'sub' declares output_format on a workflow: node; the result contract belongs to the child's returns: node — declare it there"
    );
  });

  it('rejects an output_format ajv cannot compile, naming the node', () => {
    const { workflow, error } = parseWorkflow(
      `
name: broken-contract
description: declares a contract that can never be enforced
nodes:
  - id: plan
    prompt: emit the plan result
    output_format:
      type: object
      properties:
        ready:
          $ref: "#/$defs/missing"
`,
      'broken-contract.yaml'
    );

    expect(workflow).toBeNull();
    expect(error?.errorType).toBe('validation_error');
    expect(error?.error).toContain("Node 'plan' declares an output_format that cannot be compiled");
    expect(error?.error).toContain('missing');
  });

  it('compiles a schema whose YAML differs only where JSON cannot tell, rejecting the broken one', () => {
    // JSON text writes `.inf` as `null`, so a cache keyed on it would hand node b the
    // validator node a compiled and skip b's own error.
    const { workflow, error } = parseWorkflow(
      `
name: non-finite-contracts
description: two schemas JSON text would read as one
nodes:
  - id: a
    bash: echo 1
    output_format:
      type: object
      properties:
        n: { type: number, maximum: .inf }
  - id: b
    depends_on: [a]
    bash: echo 1
    output_format:
      type: object
      properties:
        n: { type: number, maximum: null }
`,
      'non-finite-contracts.yaml'
    );

    expect(workflow).toBeNull();
    expect(error?.error).toContain("Node 'b' declares an output_format that cannot be compiled");
  });

  it('does not compile the inert output_format on a loop_group itself', () => {
    // The group's own schema governs nothing (warned and ignored), so a dangling $ref
    // there must not reject the file; only enforced schemas are compiled at load.
    const result = parseWorkflow(
      `
name: inert-group-schema
description: A loop_group whose own schema is inert
nodes:
  - id: group
    output_format:
      type: object
      properties: { done: { $ref: '#/$defs/missing' } }
    loop_group:
      until_bash: exit 0
      max_iterations: 1
      nodes:
        - id: work
          bash: echo done
`,
      'inert-group-schema.yaml'
    );
    expect(result.error).toBeNull();
    expect(result.workflow?.nodes).toHaveLength(1);
  });

  it('rejects an uncompilable output_format on a loop_group body node', () => {
    const { workflow, error } = parseWorkflow(
      `
name: broken-body-contract
description: a body node runs its own turn, so its schema must compile too
nodes:
  - id: refine
    loop_group:
      max_iterations: 2
      until_bash: 'true'
      nodes:
        - id: check
          prompt: judge the work
          output_format:
            type: object
            properties:
              done:
                $ref: "#/$defs/nope"
`,
      'broken-body-contract.yaml'
    );

    expect(workflow).toBeNull();
    expect(error?.error).toContain(
      "Node 'check' declares an output_format that cannot be compiled"
    );
  });

  it('still loads a schema carrying tolerated annotations and unknown formats', () => {
    const { workflow, error } = parseWorkflow(
      `
name: annotated-contract
description: ajv stays strict:false, so annotations are not errors
nodes:
  - id: plan
    prompt: emit the plan result
    output_format:
      type: object
      title: Plan result
      x-archon-note: an annotation ajv does not know
      properties:
        ready: { type: boolean }
        when: { type: string, format: not-a-known-format }
      required: [ready]
`,
      'annotated-contract.yaml'
    );

    expect(error).toBeNull();
    const annotated = (workflow?.nodes as DagNode[] | undefined)?.[0];
    expect(annotated !== undefined && isAgentNode(annotated)).toBe(true);
    if (annotated === undefined || !isAgentNode(annotated)) throw new Error('unreachable');
    expect(annotated.output_format).toBeDefined();
  });
});
