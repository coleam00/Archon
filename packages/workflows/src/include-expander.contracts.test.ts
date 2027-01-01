import { describe, test, expect } from 'bun:test';
import { expandWorkflowIncludes } from './include-expander';
import { wf, mapOf, nodeById, inlinePrompt, loopGroupNodes } from './include-expander.fixtures';
import { itemAsksJsonSchema } from './schemas/item-ask';
import { readEngineAsks } from './compiled-command';
import { expandComposeInstance } from './dag/nodes/compose-fan-out/compose-fan-out-expansion';

describe('expandWorkflowIncludes — returns drives primarySink (#2470)', () => {
  test('$blk.output resolves to the declared returns node (a non-sink); depends_on still waits on the sink', () => {
    const block = wf(
      'review-block',
      [
        { id: 'synthesize', prompt: 'synthesize' },
        { id: 'implement', prompt: 'implement $synthesize.output', depends_on: ['synthesize'] },
      ],
      { returns: 'synthesize' }
    );
    const parent = wf('parent', [
      { id: 'blk', include: 'review-block' },
      { id: 'consume', prompt: 'result: $blk.output', depends_on: ['blk'] },
    ]);

    const { workflows, errors } = expandWorkflowIncludes(mapOf(block, parent));
    expect(errors).toHaveLength(0);
    const consume = nodeById(workflows.get('parent')!, 'consume')!;
    expect(inlinePrompt(consume) ?? '').toBe('result: $blk__synthesize.output');
    expect(consume.depends_on).toContain('blk__implement');
  });

  test('rewrites workflow-level returns when it names an included block', () => {
    const inner = wf(
      'inner',
      [
        { id: 'result', prompt: 'result' },
        { id: 'cleanup', prompt: 'cleanup', depends_on: ['result'] },
      ],
      { returns: 'result' }
    );
    const outer = wf('outer', [{ id: 'blk', include: 'inner' }], {
      returns: 'blk',
    });
    const parent = wf('parent', [
      { id: 'outer', include: 'outer' },
      { id: 'consume', prompt: 'value: $outer.output', depends_on: ['outer'] },
    ]);

    const { workflows, errors } = expandWorkflowIncludes(mapOf(inner, outer, parent));
    expect(errors).toHaveLength(0);
    expect(workflows.get('outer')?.returns).toBe('blk__result');
    const consume = nodeById(workflows.get('parent')!, 'consume')!;
    expect(inlinePrompt(consume) ?? '').toBe('value: $outer__blk__result.output');
  });

  test('validates an outer returns.outcome against the rebound flattened return node', () => {
    const resultNode = {
      id: 'result',
      prompt: 'result',
      output_format: {
        type: 'object',
        properties: { green: { type: 'boolean' } },
        required: ['green'],
      },
    };
    const inner = wf('inner', [resultNode], { returns: 'result' });
    const outer = wf('outer', [{ id: 'blk', include: 'inner' }], {
      returns: 'blk',
      result: { outcome: 'green' },
    });

    const { workflows, errors } = expandWorkflowIncludes(mapOf(inner, outer));

    expect(errors).toHaveLength(0);
    expect(workflows.get('outer')).toMatchObject({
      returns: 'blk__result',
      result: { outcome: 'green' },
    });
  });

  // loader/contracts.test.ts proves each composition keyword's selector rules; one keyword
  // here proves those rules still run after include rebinding.
  for (const keyword of ['allOf']) {
    test(`checks composed ${keyword} outcome selectors after include rebinding`, () => {
      for (const [field, required, expected] of [
        ['green', ['green'], null],
        ['green', [], 'required'],
        ['missing', ['green'], 'not declared'],
      ] as const) {
        const inner = wf(
          'inner',
          [
            {
              id: 'result',
              prompt: 'result',
              output_format: {
                [keyword]: [
                  { type: 'object', properties: { green: { type: 'boolean' } }, required },
                  keyword === 'allOf',
                ],
              },
            },
          ],
          { returns: 'result' }
        );
        const outer = wf('outer', [{ id: 'blk', include: 'inner' }], {
          returns: 'blk',
          result: { outcome: field },
        });
        const { workflows, errors } = expandWorkflowIncludes(mapOf(inner, outer));
        if (expected === null) {
          expect(errors).toHaveLength(0);
          expect(workflows.get('outer')?.returns).toBe('blk__result');
        } else {
          expect(workflows.has('outer')).toBe(false);
          expect(errors.find(error => error.filename === 'outer')?.error).toContain(expected);
        }
      }
    });
  }

  test('rejects an outer returns.outcome after return rebinding when the child contract is invalid', () => {
    const inner = wf(
      'inner',
      [
        {
          id: 'result',
          prompt: 'result',
          output_format: {
            type: 'object',
            properties: { green: { type: 'string' } },
            required: ['green'],
          },
        },
      ],
      { returns: 'result' }
    );
    const outer = wf('outer', [{ id: 'blk', include: 'inner' }], {
      returns: 'blk',
      result: { outcome: 'green' },
    });

    const { workflows, errors } = expandWorkflowIncludes(mapOf(inner, outer));

    expect(workflows.has('outer')).toBe(false);
    expect(errors.find(error => error.filename === 'outer')?.error).toContain(
      'must declare type: boolean, or type: string with a non-empty enum of strings'
    );
  });

  test('keeps a nested outer declaration but never propagates an included workflow outcome', () => {
    const leaf = wf(
      'leaf',
      [
        {
          id: 'result',
          prompt: 'result',
          output_format: {
            type: 'object',
            properties: { green: { type: 'boolean' } },
            required: ['green'],
          },
        },
      ],
      { returns: 'result', result: { outcome: 'green' } }
    );
    const middle = wf('middle', [{ id: 'leaf-block', include: 'leaf' }], {
      returns: 'leaf-block',
    });
    const outer = wf('outer', [{ id: 'middle-block', include: 'middle' }], {
      returns: 'middle-block',
      result: { outcome: 'green' },
    });

    const { workflows, errors } = expandWorkflowIncludes(mapOf(leaf, middle, outer));

    expect(errors).toHaveLength(0);
    expect(workflows.get('middle')?.result).toBeUndefined();
    expect(workflows.get('outer')).toMatchObject({
      returns: 'middle-block__leaf-block__result',
      result: { outcome: 'green' },
    });
  });
});

describe('expandWorkflowIncludes — requires: unions instead of dropping (#1764)', () => {
  test("a composed block's requirement reaches the composing workflow, de-duplicated", () => {
    const inner = { ...wf('inner', [{ id: 'a', prompt: 'a' }]), requires: ['github' as const] };
    const mid = { ...wf('mid', [{ id: 'i', include: 'inner' }]), requires: ['github' as const] };
    const top = wf('top', [{ id: 'm', include: 'mid' }]);

    const { workflows, errors } = expandWorkflowIncludes(mapOf(inner, mid, top));
    expect(errors).toHaveLength(0);
    expect(workflows.get('top')!.requires).toEqual(['github']);
    expect(workflows.get('mid')!.requires).toEqual(['github']);
  });

  test('a workflow composing nothing that requires anything keeps requires undefined', () => {
    const block = wf('plain', [{ id: 'a', prompt: 'a' }]);
    const parent = wf('parent', [{ id: 'inc', include: 'plain' }]);
    const { workflows } = expandWorkflowIncludes(mapOf(block, parent));
    expect(workflows.get('parent')!.requires).toBeUndefined();
  });
});

describe('expandWorkflowIncludes — asks: true takes the including workflow options', () => {
  test('an included asks: true node is limited to the options of the workflow that runs it', () => {
    const verdict = {
      id: 'verdict',
      prompt: 'judge',
      asks: true,
      output_format: { type: 'object', properties: { verdict: { type: 'string' } } },
    };
    const options = [
      { id: 'send-back', does: 'The builder continues.', cost: 'A round.' },
      { id: 'take-as-is', does: 'The change goes on as it is.', cost: 'Nothing more is built.' },
    ];
    const check = wf('check', [verdict]);
    const stage = wf(
      'stage',
      [
        { id: 'chk', include: 'check' },
        {
          id: 'end',
          prompt: 'pass the asks on',
          depends_on: ['chk'],
          output_format: { type: 'object', properties: {} },
        },
      ],
      { returns: 'end', result: { asks: 'asks', options } }
    );

    const { workflows, errors } = expandWorkflowIncludes(mapOf(check, stage));
    expect(errors).toHaveLength(0);
    const asksOf = (w: string, id: string) =>
      nodeById(workflows.get(w)!, id)?.output_format?.properties as Record<string, unknown>;
    expect(asksOf('stage', 'chk__verdict').asks).toEqual(itemAsksJsonSchema({ options }));
    expect(asksOf('check', 'verdict').asks).toEqual(itemAsksJsonSchema());
    // The output check holds the node to the same workflow's declaration as its schema.
    expect(readEngineAsks(nodeById(workflows.get('stage')!, 'chk__verdict')!)).toMatchObject({
      asks: { options },
    });
  });

  test('a returns node keeps its ask record through two includes, and in a fan-out instance', () => {
    const block = wf(
      'block',
      [{ id: 'decide', prompt: 'decide', output_format: { type: 'object', properties: {} } }],
      { returns: 'decide', result: { asks: 'open' } }
    );
    const middle = wf('middle', [{ id: 'inner', include: 'block' }]);
    const top = wf('top', [
      { id: 'outer', include: 'middle' },
      { id: 'batch', include: 'block', fan_out: { items: '["x"]', as: 'item' } },
    ]);
    const { workflows, errors } = expandWorkflowIncludes(mapOf(block, middle, top));
    expect(errors).toHaveLength(0);
    expect(readEngineAsks(nodeById(workflows.get('top')!, 'outer__inner__decide')!)).toHaveProperty(
      'open'
    );

    const batch = nodeById(workflows.get('top')!, 'batch');
    if (batch?.kind !== 'compose_fan_out') throw new Error('Expected the composed fan-out');
    const instance = expandComposeInstance(
      batch,
      'x',
      {},
      workflows.get('block')!,
      new Map(),
      undefined
    );
    if ('error' in instance) throw new Error(instance.error);
    expect(readEngineAsks(instance.nodes[0]!)).toHaveProperty('open');
  });

  test('an asks: true node in a loop body keeps its record when the loop is included', () => {
    const loop = wf('loop', [
      {
        id: 'rounds',
        loop_group: {
          until_bash: 'true',
          max_iterations: 1,
          nodes: [
            {
              id: 'judge',
              prompt: 'judge',
              asks: true,
              output_format: { type: 'object', properties: {} },
            },
          ],
        },
      },
    ]);
    const parent = wf('parent', [{ id: 'blk', include: 'loop' }]);
    const { workflows, errors } = expandWorkflowIncludes(mapOf(loop, parent));
    expect(errors).toHaveLength(0);
    const [judge] = loopGroupNodes(nodeById(workflows.get('parent')!, 'blk__rounds')) ?? [];
    expect(readEngineAsks(judge!)).toEqual({ asks: {} });
  });
});
