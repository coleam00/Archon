import type { WorkflowPack } from './schemas';
import { describe, test, expect } from 'bun:test';
import { expandWorkflowIncludes } from './include-expander';
import {
  wf,
  mapOf,
  nodeById,
  composedBindings,
  composedInputs,
  inlinePrompt,
} from './include-expander.fixtures';
import { readComposedMeta, readForwardedFanOutWith } from './compiled-command';
import { commandBodies } from './test-utils';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { FileSettingError, resolveRunStartInputs } from './pack-settings';

const trackTempRoot = trackTempRoots();

describe('expandWorkflowIncludes — with input mapping', () => {
  test('inlines literals, preserves caller refs, and still namespaces internal refs', () => {
    const block = wf('parameterized', [
      { id: 'gather', bash: 'echo child' },
      {
        id: 'judge',
        prompt: 'Plan: $INPUTS.plan; scope: $gather.output; base: $INPUTS.base',
        depends_on: ['gather'],
      },
    ]);
    const parent = wf('parent', [
      { id: 'plan', bash: 'echo parent plan' },
      {
        id: 'review',
        include: 'parameterized',
        depends_on: ['plan'],
        with: { plan: '$plan.output', base: 'main' },
      },
    ]);

    const { workflows, errors } = expandWorkflowIncludes(mapOf(block, parent));
    expect(errors).toHaveLength(0);
    const judge = nodeById(workflows.get('parent')!, 'review__judge');
    expect(inlinePrompt(judge) ?? '').toBe(
      'Plan: $plan.output; scope: $review__gather.output; base: main'
    );
  });

  test('rejects an injected dangling output ref during flattened validation', () => {
    const block = wf('parameterized', [{ id: 'judge', prompt: 'Plan: $INPUTS.plan' }]);
    const parent = wf('parent', [
      { id: 'review', include: 'parameterized', with: { plan: '$nosuch.output' } },
    ]);

    const { workflows, errors } = expandWorkflowIncludes(mapOf(block, parent));
    expect(workflows.has('parent')).toBe(false);
    expect(errors.find(error => error.filename === 'parent')?.error).toContain(
      "Node 'review__judge' field 'prompt' references unknown node '$nosuch.output'"
    );
  });

  test('rejects missing inputs with include and block context', () => {
    const block = wf('parameterized', [
      { id: 'judge', prompt: 'Use $INPUTS.scope and $INPUTS.base' },
    ]);
    const parent = wf('parent', [
      { id: 'review', include: 'parameterized', with: { unused: 'allowed' } },
    ]);

    const { workflows, errors } = expandWorkflowIncludes(mapOf(block, parent));
    expect(workflows.has('parent')).toBe(false);
    const message = errors.find(error => error.filename === 'parent')?.error;
    expect(message).toContain("Node 'review'");
    expect(message).toContain("included block 'parameterized'");
    expect(message).toContain('$INPUTS.base, $INPUTS.scope');
  });

  // `$INPUTS` has no runtime resolution pass — load-time expansion is the ONLY path
  // that resolves it. A surface the macro skips therefore delivers literal
  // `$INPUTS.<name>` text to the model forever, and is never recorded in
  // missingInputs either, so a caller who forgot the value gets no load error.
  test('substitutes the AI-turn surfaces that have no runtime second chance', () => {
    const block = wf('parameterized', [
      {
        id: 'work',
        prompt: 'Main: $INPUTS.detail',
        systemPrompt: 'You handle $INPUTS.detail',
        agents: {
          helper: {
            description: 'Handles $INPUTS.detail',
            prompt: 'Sub-task: $INPUTS.detail',
          },
        },
      },
    ]);
    const parent = wf('parent', [
      { id: 'review', include: 'parameterized', with: { detail: 'CLEAN-TEMP-FILES' } },
    ]);

    const { workflows, errors } = expandWorkflowIncludes(mapOf(block, parent));
    expect(errors).toHaveLength(0);
    const expanded = workflows.get('parent')!;
    expect(nodeById(expanded, 'review__work')).toMatchObject({
      source: { kind: 'inline', prompt: 'Main: CLEAN-TEMP-FILES' },
      systemPrompt: 'You handle CLEAN-TEMP-FILES',
      agents: {
        helper: {
          description: 'Handles CLEAN-TEMP-FILES',
          prompt: 'Sub-task: CLEAN-TEMP-FILES',
        },
      },
    });
  });

  test('an unsupplied input on those same surfaces fails the load', () => {
    const block = wf('parameterized', [
      {
        id: 'work',
        prompt: 'no refs here',
        systemPrompt: 'You handle $INPUTS.fromSystem',
        agents: { helper: { description: 'd', prompt: 'Sub: $INPUTS.fromAgent' } },
      },
      { id: 'fan', workflow: 'child', fan_out: { items: '$INPUTS.fromFanOut' } },
    ]);
    const parent = wf('parent', [{ id: 'review', include: 'parameterized' }]);

    const { workflows, errors } = expandWorkflowIncludes(mapOf(block, parent));
    expect(workflows.has('parent')).toBe(false);
    const message = errors.find(error => error.filename === 'parent')?.error;
    expect(message).toContain('$INPUTS.fromAgent');
    expect(message).toContain('$INPUTS.fromFanOut');
    expect(message).toContain('$INPUTS.fromSystem');
  });

  // Inherited Object.prototype members are not supplied inputs. Reading them with a
  // plain `args[name]` lookup substitutes a native function body into the prompt
  // instead of reporting the input as missing.
  test('an inherited property name is treated as missing, not as a value', () => {
    const block = wf('parameterized', [
      { id: 'use', prompt: 'a=$INPUTS.toString b=$INPUTS.constructor c=$INPUTS.__proto__' },
    ]);
    const parent = wf('parent', [
      { id: 'review', include: 'parameterized', with: { unrelated: 'x' } },
    ]);

    const { workflows, errors } = expandWorkflowIncludes(mapOf(block, parent));
    expect(workflows.has('parent')).toBe(false);
    const message = errors.find(error => error.filename === 'parent')?.error;
    expect(message).toContain('$INPUTS.__proto__');
    expect(message).toContain('$INPUTS.constructor');
    expect(message).toContain('$INPUTS.toString');
    expect(message).not.toContain('native code');
  });

  test('an own property that shadows an inherited name still substitutes', () => {
    const block = wf('parameterized', [{ id: 'use', prompt: 'v=$INPUTS.toString' }]);
    const parent = wf('parent', [
      { id: 'review', include: 'parameterized', with: { toString: 'literal-value' } },
    ]);

    const { workflows, errors } = expandWorkflowIncludes(mapOf(block, parent));
    expect(errors).toHaveLength(0);
    const use = nodeById(workflows.get('parent')!, 'review__use');
    expect(inlinePrompt(use) ?? '').toBe('v=literal-value');
  });

  test('two callers substitute independently', () => {
    const block = wf('parameterized', [{ id: 'use', prompt: 'Use $INPUTS.value' }]);
    const parent = wf('parent', [
      { id: 'first', include: 'parameterized', with: { value: 'alpha' } },
      { id: 'second', include: 'parameterized', with: { value: 'beta' } },
    ]);

    const { workflows, errors } = expandWorkflowIncludes(mapOf(block, parent));
    expect(errors).toHaveLength(0);
    const expanded = workflows.get('parent')!;
    const first = nodeById(expanded, 'first__use');
    const second = nodeById(expanded, 'second__use');
    expect(inlinePrompt(first) ?? '').toBe('Use alpha');
    expect(inlinePrompt(second) ?? '').toBe('Use beta');
  });

  test('keeps an injected parent ref parent-scoped when a child id collides', () => {
    const block = wf('parameterized', [
      { id: 'gather', bash: 'echo child' },
      {
        id: 'use',
        prompt: 'Parent: $INPUTS.plan; child: $gather.output',
        depends_on: ['gather'],
      },
    ]);
    const parent = wf('parent', [
      { id: 'gather', bash: 'echo parent' },
      {
        id: 'review',
        include: 'parameterized',
        depends_on: ['gather'],
        with: { plan: '$gather.output' },
      },
    ]);

    const { workflows, errors } = expandWorkflowIncludes(mapOf(block, parent));
    expect(errors).toHaveLength(0);
    const use = nodeById(workflows.get('parent')!, 'review__use');
    expect(inlinePrompt(use) ?? '').toBe('Parent: $gather.output; child: $review__gather.output');
  });

  test('forwards an input through a nested include', () => {
    const leaf = wf('leaf', [{ id: 'use', prompt: 'Leaf: $INPUTS.value' }]);
    const middle = wf('middle', [
      { id: 'inner', include: 'leaf', with: { value: '$INPUTS.forwarded' } },
    ]);
    const parent = wf('parent', [
      { id: 'plan', bash: 'echo plan' },
      {
        id: 'outer',
        include: 'middle',
        depends_on: ['plan'],
        with: { forwarded: '$plan.output' },
      },
    ]);

    const { workflows, errors } = expandWorkflowIncludes(mapOf(leaf, middle, parent));
    expect(errors).toHaveLength(0);
    const use = nodeById(workflows.get('parent')!, 'outer__inner__use');
    expect(inlinePrompt(use) ?? '').toBe('Leaf: $plan.output');
  });

  test('substitutes in when expressions and inside fenced text', () => {
    const block = wf('parameterized', [
      {
        id: 'use',
        prompt: '```\n$INPUTS.example $INPUTS.example\n``` empty=[$INPUTS.empty]',
        when: "$INPUTS.condition == 'go'",
      },
    ]);
    const parent = wf('parent', [
      { id: 'gate', bash: 'echo go' },
      {
        id: 'review',
        include: 'parameterized',
        depends_on: ['gate'],
        with: { example: 'literal', empty: '', condition: '$gate.output' },
      },
    ]);

    const { workflows, errors } = expandWorkflowIncludes(mapOf(block, parent));
    expect(errors).toHaveLength(0);
    const use = nodeById(workflows.get('parent')!, 'review__use');
    expect(use?.when).toBe("$gate.output == 'go'");
    expect(inlinePrompt(use) ?? '').toBe('```\nliteral literal\n``` empty=[]');
  });

  test('rejects a when expression made unparseable by input substitution', () => {
    const block = wf('parameterized', [
      { id: 'probe', bash: 'echo go' },
      {
        id: 'use',
        prompt: 'work',
        depends_on: ['probe'],
        when: "$INPUTS.mode == 'fast' && $probe.output == 'go'",
      },
    ]);
    block.inputs = { mode: { default: 'fast' } };
    const parent = wf('parent', [{ id: 'review', include: 'parameterized' }]);

    const { workflows, errors } = expandWorkflowIncludes(mapOf(block, parent));

    expect(workflows.has('parent')).toBe(false);
    const error = errors.find(candidate => candidate.filename === 'parent')?.error;
    expect(error).toContain("Node 'review'");
    expect(error).toContain("$INPUTS.mode == 'fast' && $review__probe.output == 'go'");
    expect(error).toContain("fast == 'fast' && $review__probe.output == 'go'");
    expect(error).toContain('right-hand side');
  });

  test('rejects an unchanged malformed when expression', () => {
    const block = wf('parameterized', [{ id: 'use', prompt: 'work', when: 'not an atom' }]);
    block.inputs = { mode: { default: 'fast' } };
    const parent = wf('parent', [{ id: 'review', include: 'parameterized' }]);

    const { workflows, errors } = expandWorkflowIncludes(mapOf(block, parent));

    expect(workflows.has('parent')).toBe(false);
    expect(errors.some(error => error.error.includes('unsupported condition syntax'))).toBe(true);
  });

  test('substitutes inputs across every other supported inline node surface', () => {
    const block = wf('parameterized', [
      { id: 'shell', bash: 'echo $INPUTS.value' },
      {
        id: 'loop',
        loop: {
          prompt: 'Do $INPUTS.value',
          max_iterations: 1,
          until_bash: 'test $INPUTS.value = done',
        },
      },
      { id: 'cancel', cancel: 'Stop: $INPUTS.value' },
      {
        id: 'subrun',
        workflow: 'child',
        input: 'scope=$INPUTS.value',
        fan_out: { items: '["$INPUTS.value"]' },
      },
      {
        id: 'group',
        loop_group: {
          max_iterations: 1,
          until_bash: 'test $INPUTS.value = done',
          nodes: [{ id: 'body', bash: 'echo $INPUTS.value' }],
        },
      },
    ]);
    const parent = wf('parent', [
      { id: 'review', include: 'parameterized', with: { value: 'done' } },
    ]);

    const { workflows, errors } = expandWorkflowIncludes(mapOf(block, parent));
    expect(errors).toHaveLength(0);
    const expanded = workflows.get('parent')!;
    const loop = nodeById(expanded, 'review__loop');
    const group = nodeById(expanded, 'review__group');
    // Shell slots keep the reference, which the executor renders as an env read.
    expect(nodeById(expanded, 'review__shell')).toMatchObject({
      script: 'echo $INPUTS.value',
      runtime: 'sh',
    });
    expect(loop).toMatchObject({
      loop: { prompt: 'Do done', until_bash: 'test $INPUTS.value = done' },
    });
    expect(nodeById(expanded, 'review__cancel')).toMatchObject({ reason: 'Stop: done' });
    expect(nodeById(expanded, 'review__subrun')).toMatchObject({
      input: 'scope=done',
      // fan_out.items is a live data-string surface that rewriteNodeOutputRefs already
      // walks; the macro must walk it too or the literal reaches the executor, which
      // JSON.parses it and spawns a child per unsubstituted placeholder.
      fan_out: { items: '["done"]' },
    });
    expect(group).toMatchObject({
      loop_group: {
        until_bash: 'test $INPUTS.value = done',
        nodes: [{ id: 'body', script: 'echo $INPUTS.value', runtime: 'sh' }],
      },
    });
  });
});

describe('expandWorkflowIncludes — with vs declared inputs (#2470)', () => {
  test('applies a declared default for an omitted input', () => {
    const block = wf('blk', [{ id: 'work', prompt: 'style: $INPUTS.style' }], {
      inputs: { style: { default: 'strict' } },
    });
    const parent = wf('parent', [{ id: 'blk', include: 'blk' }]);
    const { workflows, errors } = expandWorkflowIncludes(mapOf(block, parent));
    expect(errors).toHaveLength(0);
    const work = nodeById(workflows.get('parent')!, 'blk__work')!;
    expect(inlinePrompt(work) ?? '').toBe('style: strict');
  });

  test('errors on a missing required input', () => {
    const block = wf('blk', [{ id: 'work', prompt: 'diff: $INPUTS.diff' }], {
      inputs: { diff: { required: true } },
    });
    const parent = wf('parent', [{ id: 'blk', include: 'blk' }]);
    const { workflows, errors } = expandWorkflowIncludes(mapOf(block, parent));
    expect(workflows.has('parent')).toBe(false);
    expect(errors.find(e => e.filename === 'parent')?.error).toContain("requires input 'diff'");
  });

  // An include has no message of its own: its caller fills the input through `with:`.
  test.each([
    { with: undefined, text: undefined },
    { with: { task: '  ' }, text: undefined },
    { with: { task: 'the bug' }, text: 'fix: the bug' },
  ])('an included workflow that needs a message, given with: %p', ({ with: args, text }) => {
    const block = wf('blk', [{ id: 'work', prompt: 'fix: $INPUTS.task' }], {
      inputs: { task: { required: true, from: 'message' } },
    });
    const middle = wf('middle', [{ id: 'in', include: 'blk', ...(args ? { with: args } : {}) }]);
    const outer = wf('outer', [{ id: 'mid', include: 'middle' }]);
    const { workflows, errors } = expandWorkflowIncludes(mapOf(block, middle, outer));
    for (const [name, id] of [
      ['middle', 'in__work'],
      ['outer', 'mid__in__work'],
    ] as const) {
      const workflow = workflows.get(name);
      if (text !== undefined) {
        expect(inlinePrompt(nodeById(workflow!, id)!)).toBe(text);
        continue;
      }
      expect(workflow).toBeUndefined();
      expect(errors.find(e => e.filename === name)?.error).toContain(
        "requires input 'task'. Pass it through 'with:'."
      );
    }
  });

  test('errors on a caller with: key the block does not declare', () => {
    const block = wf('blk', [{ id: 'work', prompt: 'x' }], {
      inputs: { known: { default: 'v' } },
    });
    const parent = wf('parent', [{ id: 'blk', include: 'blk', with: { unknown: 'oops' } }]);
    const { workflows, errors } = expandWorkflowIncludes(mapOf(block, parent));
    expect(workflows.has('parent')).toBe(false);
    expect(errors.find(e => e.filename === 'parent')?.error).toContain(
      "does not declare input 'unknown'"
    );
  });

  test('a block with NO declared inputs keeps Phase-1 passthrough (undeclared key accepted)', () => {
    const block = wf('blk', [{ id: 'work', prompt: 'v: $INPUTS.v' }]);
    const parent = wf('parent', [
      { id: 'blk', include: 'blk', with: { v: 'hello', extra: 'ignored' } },
    ]);
    const { workflows, errors } = expandWorkflowIncludes(mapOf(block, parent));
    expect(errors).toHaveLength(0);
    const work = nodeById(workflows.get('parent')!, 'blk__work')!;
    expect(inlinePrompt(work) ?? '').toBe('v: hello');
  });
});

describe('expandWorkflowIncludes — workflow: node `with:` values (#2470)', () => {
  test('namespaces child-local node refs and substitutes $INPUTS in every with: value', () => {
    // Block: a local node whose output is forwarded to a child workflow alongside
    // an `$INPUTS`-sourced value. Both surfaces live in `with:`, which the
    // expander must walk exactly like `input:` and `fan_out.items`.
    const block = wf(
      'caller-blk',
      [
        { id: 'local', bash: 'echo hi' },
        {
          id: 'call',
          workflow: 'child',
          depends_on: ['local'],
          with: { payload: '$local.output', style: '$INPUTS.style' },
        },
      ],
      { inputs: { style: { default: 'strict' } } }
    );
    const parent = wf('parent', [{ id: 'outer', include: 'caller-blk' }]);

    const { workflows, errors } = expandWorkflowIncludes(mapOf(block, parent));
    expect(errors).toHaveLength(0);

    const call = nodeById(workflows.get('parent')!, 'outer__call')!;
    expect('with' in call ? call.with : undefined).toEqual({
      payload: '$outer__local.output',
      style: 'strict',
    });
  });
});

describe('expandWorkflowIncludes — typed with: values (#2637)', () => {
  test('typed literals splice as canonical text into prompt surfaces', () => {
    const block = wf('typed-blk', [
      { id: 'think', prompt: 'flag=$INPUTS.flag items=$INPUTS.items' },
    ]);
    const parent = wf('parent', [
      { id: 'use', include: 'typed-blk', with: { flag: true, items: ['a', 'b'], count: 3 } },
    ]);

    const { workflows, errors } = expandWorkflowIncludes(mapOf(block, parent));
    expect(errors).toHaveLength(0);
    const think = nodeById(workflows.get('parent')!, 'use__think');
    expect(inlinePrompt(think) ?? '').toBe('flag=true items=["a","b"]');
  });

  test('a whole-$INPUTS with: value position forwards the LOGICAL value; templates splice text', () => {
    const block = wf(
      'fwd-blk',
      [
        {
          id: 'call',
          workflow: 'child',
          with: { x: '$INPUTS.flag', label: 'v=$INPUTS.flag' },
        },
      ],
      { inputs: { flag: {} } }
    );
    const parent = wf('parent', [{ id: 'outer', include: 'fwd-blk', with: { flag: true } }]);

    const { workflows, errors } = expandWorkflowIncludes(mapOf(block, parent));
    expect(errors).toHaveLength(0);
    const call = nodeById(workflows.get('parent')!, 'outer__call')!;
    expect('with' in call ? call.with : undefined).toEqual({ x: true, label: 'v=true' });
  });

  test('forwards a whole input object through a nested deferred fan-out with value', () => {
    const leaf = wf('leaf', [{ id: 'run', prompt: 'work' }]);
    const block = wf(
      'fan-block',
      [
        {
          id: 'fan',
          include: 'leaf',
          with: { config: '$INPUTS.config' },
          fan_out: { items: '["one"]', as: 'item' },
        },
      ],
      { inputs: { config: {} } }
    );
    const parent = wf('parent', [
      { id: 'use', include: 'fan-block', with: { config: { mode: 'strict' } } },
    ]);

    const { workflows, errors } = expandWorkflowIncludes(mapOf(leaf, block, parent));
    expect(errors).toHaveLength(0);
    const fan = nodeById(workflows.get('parent')!, 'use__fan');
    expect(fan).toMatchObject({
      kind: 'compose_fan_out',
      with: { config: { mode: 'strict' } },
    });
  });

  test('the composed-node stamp keeps typed inputs logical for shell env delivery', () => {
    const block = wf('stamp-blk', [{ id: 'run', bash: 'echo hi' }], {
      inputs: { flag: {}, note: {} },
    });
    const parent = wf('parent', [
      { id: 'use', include: 'stamp-blk', with: { flag: false, note: 'text' } },
    ]);

    const { workflows, errors } = expandWorkflowIncludes(mapOf(block, parent));
    expect(errors).toHaveLength(0);
    const run = nodeById(workflows.get('parent')!, 'use__run');
    expect(composedInputs(run)).toEqual({ flag: false, note: 'text' });
  });

  test('command/script node-local bindings are walked: refs namespaced, $INPUTS resolved', () => {
    const block = wf(
      'bind-blk',
      [
        { id: 'gather', bash: 'echo data' },
        {
          id: 'consume',
          script: 'console.log("x")',
          runtime: 'bun',
          depends_on: ['gather'],
          with: {
            data: '$gather.output',
            mode: '$INPUTS.mode',
            guarded: { from: '$gather.output.field', if_skipped: '$INPUTS.mode' },
          },
        },
      ],
      { inputs: { mode: {} } }
    );
    const parent = wf('parent', [{ id: 'use', include: 'bind-blk', with: { mode: true } }]);

    const { workflows, errors } = expandWorkflowIncludes(mapOf(block, parent));
    expect(errors).toHaveLength(0);
    const consume = nodeById(workflows.get('parent')!, 'use__consume')!;
    expect('with' in consume ? consume.with : undefined).toEqual({
      data: '$use__gather.output',
      mode: true,
      guarded: { from: '$use__gather.output.field', if_skipped: true },
    });
  });

  test('an object forwarded into a command/script binding position fails the expansion, never mid-run', () => {
    // The schema promises a load error for a non-directive object on these maps, and
    // only substitution can smuggle one past it: the block's string is valid at its
    // own parse, then the caller supplies an object for the input. Re-validate after
    // the macro (the substituteWhen precedent) so the workflow never lists clean and
    // then fails at the node after upstream cost.
    const block = wf(
      'bind-obj-blk',
      [
        {
          id: 'consume',
          script: 'console.log("x")',
          runtime: 'bun',
          with: { mode: '$INPUTS.mode' },
        },
      ],
      { inputs: { mode: {} } }
    );
    const parent = wf('parent', [
      { id: 'use', include: 'bind-obj-blk', with: { mode: { nested: 'object' } } },
    ]);

    const { workflows, errors } = expandWorkflowIncludes(mapOf(block, parent));
    expect(workflows.has('parent')).toBe(false);
    const message = errors.find(e => e.filename === 'parent')?.error;
    expect(message).toContain("binding 'mode'");
    expect(message).toContain('OBJECT');
  });
});

// Settings belong to the run: an included block reads only what its includer passes.
// A raw `INPUTS_<NAME>` read of one of the block's own pack settings would otherwise get
// the including run's value, so it fails the load like the `$INPUTS.<name>` form.
describe("expandWorkflowIncludes — an included block's raw reads of its pack settings", () => {
  const betaPack = {
    key: 'beta',
    source: 'project' as const,
    settings: { tone: { type: 'string' as const } },
  };
  const block = (nodes: unknown[]): ReturnType<typeof wf> =>
    wf('beta-block', nodes, { pack: betaPack });
  const expand = (
    blockNodes: unknown[],
    withMap?: Record<string, string>
  ): ReturnType<typeof expandWorkflowIncludes> =>
    expandWorkflowIncludes(
      mapOf(
        block(blockNodes),
        wf('host', [
          { id: 'blk', include: 'beta-block', ...(withMap !== undefined ? { with: withMap } : {}) },
        ])
      )
    );

  const surfaces: { surface: string; node: unknown; read: string }[] = [
    { surface: 'bash', node: { id: 'shell', bash: 'echo "$INPUTS_TONE"' }, read: 'shell' },
    {
      surface: 'inline script',
      node: { id: 'shell', runtime: 'bun', script: 'console.log(process.env.INPUTS_TONE)' },
      read: 'shell',
    },
    {
      surface: 'loop until_bash',
      node: {
        id: 'shell',
        loop: {
          prompt: 'go',
          max_iterations: 1,
          until_bash: 'test -n "${INPUTS_TONE}"',
        },
      },
      read: 'shell',
    },
    {
      surface: 'loop_group until_bash',
      node: {
        id: 'shell',
        loop_group: {
          max_iterations: 1,
          until_bash: 'test -n "$INPUTS_TONE"',
          nodes: [{ id: 'body', bash: 'echo body' }],
        },
      },
      read: 'shell',
    },
    {
      surface: 'loop_group body',
      node: {
        id: 'group',
        loop_group: {
          until_bash: 'true',
          max_iterations: 1,
          nodes: [{ id: 'shell', bash: 'echo "$INPUTS_TONE"' }],
        },
      },
      read: 'shell',
    },
  ];

  for (const { surface, node, read } of surfaces) {
    test(`a ${surface} read the includer does not pass fails the load`, () => {
      const { workflows, errors } = expand([node]);
      expect(workflows.has('host')).toBe(false);
      const message = errors.find(error => error.filename === 'host')?.error;
      expect(message).toContain("Node 'blk'");
      expect(message).toContain(`included node '${read}'`);
      expect(message).toContain("'INPUTS_TONE'");
      expect(message).toContain("(pack setting 'tone')");
    });

    test(`a ${surface} read the includer passes loads`, () => {
      const { workflows, errors } = expand([node], { tone: 'passed' });
      expect(errors).toHaveLength(0);
      expect(workflows.has('host')).toBe(true);
    });
  }

  test("a script node's own with: binding of the setting loads", () => {
    const { errors } = expand([
      {
        id: 'shell',
        runtime: 'bun',
        script: 'console.log(process.env.INPUTS_TONE)',
        with: { tone: 'own' },
      },
    ]);
    expect(errors).toHaveLength(0);
  });

  test('an own with: key binds a hyphenated setting under the name the runtime gives it', () => {
    const hyphenated = { ...betaPack, settings: { 'my-tone': { type: 'string' as const } } };
    const { errors } = expandWorkflowIncludes(
      mapOf(
        wf(
          'beta-block',
          [
            {
              id: 'shell',
              runtime: 'bun',
              script: 'console.log(process.env.INPUTS_MY_TONE)',
              with: { my_tone: 'own' },
            },
          ],
          { pack: hyphenated }
        ),
        wf('host', [{ id: 'blk', include: 'beta-block' }])
      )
    );
    expect(errors).toHaveLength(0);
  });

  test('a raw read of a name that is not a pack setting is not this check', () => {
    const { errors } = expand([{ id: 'shell', bash: 'echo "$INPUTS_MOOD"' }]);
    expect(errors).toHaveLength(0);
  });
});

// From its own pack, a block reads the run's settings as it does run directly: each read
// setting its includer does not pass is forwarded as the includer's own `$INPUTS.<name>`.
describe('expandWorkflowIncludes — a block included from its own pack reads its settings', () => {
  const packOf = (key: string): WorkflowPack => ({
    key,
    source: 'project',
    settings: { tone: { type: 'string' }, mood: { type: 'string' } },
  });
  const reader = (name: string, key: string, extra: object = {}): ReturnType<typeof wf> =>
    wf(
      name,
      [
        { id: 'speak', prompt: 'tone is $INPUTS.tone' },
        { id: 'shell', bash: 'echo $INPUTS.tone "$INPUTS_TONE"', depends_on: ['speak'] },
      ],
      { pack: packOf(key), ...extra }
    );
  const errorOf = (
    result: ReturnType<typeof expandWorkflowIncludes>,
    name: string
  ): string | undefined => result.errors.find(e => e.filename === name)?.error;

  test('loads with no with:, keeps the reference for the run, and forwards only read settings', () => {
    const result = expandWorkflowIncludes(
      mapOf(
        reader('block', 'p'),
        wf('host', [{ id: 'blk', include: 'block' }], { pack: packOf('p') })
      )
    );
    expect(result.errors).toHaveLength(0);
    const host = result.workflows.get('host')!;
    expect(inlinePrompt(nodeById(host, 'blk__speak'))).toBe('tone is $INPUTS.tone');
    const shell = nodeById(host, 'blk__shell');
    expect(shell).toMatchObject({ script: 'echo $INPUTS.tone "$INPUTS_TONE"' });
    expect(composedInputs(shell)).toEqual({ tone: '$INPUTS.tone' });
  });

  test("the block's own inputs: neither refuses nor needs the setting", () => {
    const block = reader('block', 'p', { inputs: { topic: { default: 'x' } } });
    const result = expandWorkflowIncludes(
      mapOf(
        block,
        wf(
          'host',
          [
            { id: 'silent', include: 'block' },
            { id: 'passing', include: 'block', with: { tone: 'loud' } },
          ],
          { pack: packOf('p') }
        )
      )
    );
    expect(result.errors).toHaveLength(0);
    const host = result.workflows.get('host')!;
    expect(inlinePrompt(nodeById(host, 'silent__speak'))).toBe('tone is $INPUTS.tone');
    expect(inlinePrompt(nodeById(host, 'passing__speak'))).toBe('tone is loud');
  });

  test('a host in another pack still has to pass the setting', () => {
    const result = expandWorkflowIncludes(
      mapOf(
        reader('block', 'p'),
        wf('host', [{ id: 'blk', include: 'block' }], { pack: packOf('q') })
      )
    );
    expect(result.workflows.has('host')).toBe(false);
    expect(errorOf(result, 'host')).toContain('references missing input $INPUTS.tone');
  });

  test('a forwarded setting must be passed where the chain changes pack', () => {
    const middle = wf('middle', [{ id: 'inner', include: 'block' }], { pack: packOf('p') });
    const result = expandWorkflowIncludes(
      mapOf(
        reader('block', 'p'),
        middle,
        wf('silent', [{ id: 'mid', include: 'middle' }], { pack: packOf('q') }),
        wf('passing', [{ id: 'mid', include: 'middle', with: { tone: 'loud' } }], {
          pack: packOf('q'),
        })
      )
    );
    expect(result.workflows.has('middle')).toBe(true);
    expect(result.workflows.has('silent')).toBe(false);
    expect(errorOf(result, 'silent')).toContain('references missing input $INPUTS.tone');
    const passing = result.workflows.get('passing')!;
    expect(inlinePrompt(nodeById(passing, 'mid__inner__speak'))).toBe('tone is loud');
    expect(composedInputs(nodeById(passing, 'mid__inner__shell'))).toEqual({ tone: 'loud' });
  });

  test('a setting stays marked forwarded only while every level out forwards it', () => {
    const middle = wf('middle', [{ id: 'inner', include: 'block' }], { pack: packOf('p') });
    const result = expandWorkflowIncludes(
      mapOf(
        reader('block', 'p'),
        middle,
        wf('same', [{ id: 'mid', include: 'middle' }], { pack: packOf('p') }),
        wf('explicit', [{ id: 'mid', include: 'middle', with: { tone: '$INPUTS.tone' } }], {
          pack: packOf('q'),
        })
      )
    );
    expect(result.errors).toHaveLength(0);
    const shellOf = (name: string) =>
      readComposedMeta(nodeById(result.workflows.get(name)!, 'mid__inner__shell')!);
    expect(shellOf('same')?.forwarded).toEqual(['tone']);
    // The same `$INPUTS.tone` value, now an explicit binding: an absent run value fails.
    expect(shellOf('explicit')?.inputs).toEqual({ tone: '$INPUTS.tone' });
    expect(shellOf('explicit')?.forwarded).toBeUndefined();
  });

  test("a composed fan-out carries the forwarded setting in its node's with:", () => {
    const fanOut = {
      id: 'fan',
      include: 'block',
      fan_out: { items: '[1,2]', as: 'item', max_parallel: 2, join: 'all_success' },
    };
    const result = expandWorkflowIncludes(
      mapOf(
        reader('block', 'p'),
        wf('middle', [fanOut], { pack: packOf('p') }),
        wf('same', [{ id: 'mid', include: 'middle' }], { pack: packOf('p') }),
        wf('silent', [{ id: 'mid', include: 'middle' }], { pack: packOf('q') }),
        wf('explicit', [{ id: 'mid', include: 'middle', with: { tone: '$INPUTS.tone' } }], {
          pack: packOf('q'),
        })
      )
    );
    const forwardedIn = (name: string) =>
      readForwardedFanOutWith(nodeById(result.workflows.get(name)!, 'mid__fan')!);
    expect(forwardedIn('same')).toEqual(['tone']);
    expect(forwardedIn('explicit')).toEqual([]);
    const fan = nodeById(result.workflows.get('middle')!, 'fan') as { with?: unknown };
    expect(fan.with).toEqual({ tone: '$INPUTS.tone' });
    expect(readForwardedFanOutWith(fan)).toEqual(['tone']);
    expect(result.workflows.has('silent')).toBe(false);
    expect(errorOf(result, 'silent')).toContain('references missing input $INPUTS.tone');
  });
});

describe('expandWorkflowIncludes — a with: value for a setting of the block', () => {
  const pack: WorkflowPack = {
    key: 'kit',
    source: 'project',
    settings: {
      version: { type: 'string' },
      tracker: { type: 'enum', values: ['github', 'linear'] },
    },
  };
  const block = wf(
    'block',
    [{ id: 'say', prompt: '$INPUTS.version $INPUTS.tracker $INPUTS.own' }],
    {
      pack,
    }
  );
  const errorOf = (...workflows: Parameters<typeof mapOf>) =>
    expandWorkflowIncludes(mapOf(...workflows)).errors.find(error => error.filename === 'parent')
      ?.error;
  const include = (values: Record<string, unknown>, fields = {}) =>
    wf('parent', [{ id: 'blk', include: 'block', with: values, ...fields }]);

  test('refuses a number, and keeps the number of an input that is no setting', () => {
    const own = 1.1;
    const refused = errorOf(block, include({ version: 1.1, tracker: 'github', own }));
    expect(refused).toContain("Node 'blk'");
    expect(refused).toContain("input 'version' must be a string (quote it in YAML)");

    const { workflows, errors } = expandWorkflowIncludes(
      mapOf(block, include({ version: '1.10', tracker: 'github', own }))
    );
    expect(errors).toEqual([]);
    const say = nodeById(workflows.get('parent')!, 'blk__say');
    expect(composedInputs(say)).toEqual({ version: '1.10', tracker: 'github', own });
  });

  test('refuses a literal a fan-out include passes, and leaves the item to the run', () => {
    const fanOut = { fan_out: { items: '["github"]', as: 'tracker' } };
    expect(errorOf(block, include({ version: 1.1, own: 'x' }, fanOut))).toContain("'version'");
    expect(errorOf(block, include({ version: '1.1', own: 'x' }, fanOut))).toBeUndefined();
  });

  test('refuses a value that reaches the setting through an include in between, in a loop too', () => {
    const inner = {
      id: 'inner',
      include: 'block',
      with: { version: '1', tracker: '$INPUTS.choice', own: 'x' },
    };
    const middles = [
      wf('middle', [inner]),
      wf('middle', [
        { id: 'loop', loop_group: { max_iterations: 1, until_bash: 'true', nodes: [inner] } },
      ]),
    ];
    const parent = (choice: string) =>
      wf('parent', [{ id: 'mid', include: 'middle', with: { choice } }]);
    for (const middle of middles) {
      const refused = errorOf(block, middle, parent('jira'));
      expect(refused).toContain("Node 'mid'");
      expect(refused).toContain("input 'tracker' must be one of github, linear");
      expect(errorOf(block, middle, parent('linear'))).toBeUndefined();
    }
  });
});

describe('expandWorkflowIncludes — a binding directive in with: (#5760)', () => {
  const directive = { from: '$a.output', if_skipped: null };

  test('reaches an AI prompt and a bash env through nested includes, with its producer namespaced', () => {
    const inner = wf(
      'inner',
      [
        { id: 'p', prompt: 'y=[$INPUTS.y]' },
        { id: 'b', bash: 'echo $INPUTS.y' },
      ],
      { inputs: { y: {} } }
    );
    const middle = wf('middle', [{ id: 'm', include: 'inner', with: { y: '$INPUTS.x' } }], {
      inputs: { x: {} },
    });
    // The directive's producer is a sibling inside a block that is itself included, so
    // the outermost level must rename `a` inside the directive too.
    const top = wf('top', [
      { id: 'a', bash: 'echo a' },
      {
        id: 'use',
        include: 'middle',
        depends_on: ['a'],
        trigger_rule: 'all_done',
        with: { x: directive },
      },
    ]);
    const root = wf('root', [{ id: 't', include: 'top' }]);

    const { workflows, errors } = expandWorkflowIncludes(mapOf(inner, middle, top, root));
    expect(errors).toEqual([]);
    const flat = workflows.get('root')!;
    const namespaced = { from: '$t__a.output', if_skipped: null };
    const prompt = nodeById(flat, 't__use__m__p');
    expect(inlinePrompt(prompt)).toBe('y=[$INPUTS.x]');
    expect(composedBindings(prompt)).toEqual({ x: namespaced });
    expect(composedInputs(nodeById(flat, 't__use__m__b'))?.y).toEqual(namespaced);
  });

  test('a surface substituted at load refuses it, naming the node and field', () => {
    const block = wf('blk', [{ id: 'n', prompt: 'work', systemPrompt: 'Mode $INPUTS.x' }], {
      inputs: { x: {} },
    });
    const parent = wf('parent', [
      { id: 'a', bash: 'echo a' },
      { id: 'use', include: 'blk', depends_on: ['a'], with: { x: directive } },
    ]);
    const { workflows, errors } = expandWorkflowIncludes(mapOf(block, parent));
    expect(workflows.has('parent')).toBe(false);
    expect(errors.find(e => e.filename === 'parent')?.error).toContain(
      "input 'x' is a binding directive, which resolves at run time, but included node 'n' reads it in 'systemPrompt'"
    );
  });

  test('a producer the include does not depend on fails the load', () => {
    const block = wf('blk', [{ id: 'n', bash: 'echo $INPUTS.x' }], { inputs: { x: {} } });
    const parent = wf('parent', [
      { id: 'a', bash: 'echo a' },
      { id: 'use', include: 'blk', with: { x: directive } },
    ]);
    const { workflows, errors } = expandWorkflowIncludes(mapOf(block, parent));
    expect(workflows.has('parent')).toBe(false);
    expect(errors.find(e => e.filename === 'parent')?.error).toContain(
      "Node 'n' inside included workflow 'blk' field 'inputs.x.from' references '$a.output', which is not an upstream dependency — add 'a' to 'use'.depends_on"
    );
  });
});

// A fresh run checks only the `file: true` settings its workflow reads, so expansion,
// which sees included blocks and command bodies, records which those are.
describe('expandWorkflowIncludes — the file settings a workflow reads', () => {
  const pack: WorkflowPack = {
    key: 'p',
    source: 'project',
    settings: {
      brief: { type: 'string', file: true },
      policy: { type: 'string', file: true },
      tone: { type: 'string' },
    },
  };
  const readsOf = (
    workflows: Map<string, ReturnType<typeof wf>>,
    commands: [string, string | null][] = []
  ): Record<string, readonly string[] | undefined> => {
    const result = expandWorkflowIncludes(workflows, commandBodies(commands));
    expect(result.errors).toHaveLength(0);
    return Object.fromEntries(
      [...result.workflows].map(([name, w]) => [name, w.pack?.fileSettingReads])
    );
  };

  const readsPolicy = (bound: Record<string, string>) => ({
    id: 'a',
    script: 'console.log(process.env.INPUTS_POLICY)',
    runtime: 'bun',
    with: bound,
  });

  const blockInputs = { policy: { required: true }, item: { required: false } };
  const missingDefault = {
    ...pack.settings,
    policy: { type: 'string' as const, file: true as const, default: 'missing.md' },
  };
  const loopOn = (command: string) => ({
    id: 'repeat',
    loop: { command, until_bash: 'true', max_iterations: 1 },
  });
  const fanOutOf = (bound: Record<string, string>) => ({
    id: 'fan',
    include: 'block',
    with: bound,
    fan_out: { items: '["x"]', as: 'item' },
  });
  const wrap = (bound: Record<string, string>) => ({
    id: 'wrapped',
    include: 'inner',
    with: bound,
  });

  test('counts prompt, bash env, command-body and same-pack include reads, and nothing else', () => {
    expect(
      readsOf(
        mapOf(
          wf('prompted', [{ id: 'a', prompt: 'follow $INPUTS.policy and $INPUTS.tone' }], { pack }),
          wf('shelled', [{ id: 'a', bash: 'cat "${INPUTS_BRIEF:-x}"' }], { pack }),
          wf('commanded', [{ id: 'a', command: 'land' }], { pack }),
          wf('host', [{ id: 'blk', include: 'prompted' }], { pack }),
          wf('silent', [{ id: 'a', bash: 'echo "$INPUTS_TONE"' }], { pack }),
          // Its own `with:` replaces the pack value in the script's env, unless it passes it.
          wf('shadowed', [readsPolicy({ policy: './fixed.md' })], { pack }),
          wf('passed', [readsPolicy({ policy: '$INPUTS.policy' })], { pack })
        ),
        [['land', 'read $INPUTS.policy first']]
      )
    ).toEqual({
      prompted: ['policy'],
      shelled: ['brief'],
      commanded: ['policy'],
      host: ['policy'],
      silent: [],
      shadowed: [],
      passed: ['policy'],
    });
  });

  test('a with: key replaces a hyphenated setting under the name the runtime binds', () => {
    const hyphenated: WorkflowPack = {
      key: 'p',
      source: 'project',
      settings: { 'my-policy': { type: 'string', file: true } },
    };
    const readsMyPolicy = (bound: Record<string, string>) => ({
      id: 'a',
      script: 'console.log(process.env.INPUTS_MY_POLICY)',
      runtime: 'bun',
      with: bound,
    });
    expect(
      readsOf(
        mapOf(
          wf('shadowed', [readsMyPolicy({ my_policy: './fixed.md' })], { pack: hyphenated }),
          wf('passed', [readsMyPolicy({ my_policy: '$INPUTS.my-policy' })], {
            pack: hyphenated,
          })
        )
      )
    ).toEqual({ shadowed: [], passed: ['my-policy'] });
  });

  // A fan-out body gets only what its fan-out node's `with:` passes, through every
  // include around it, so a start checks a file setting only when that binding forwards it.
  test.each([
    ['passes a file directly', [fanOutOf({ policy: './fixed.md' })], []],
    ['forwards the setting', [fanOutOf({ policy: '$INPUTS.policy' })], ['policy']],
    ['is wrapped by an include that passes a file', [wrap({ policy: './fixed.md' })], []],
    ['is wrapped by an include that forwards it', [wrap({ policy: '$INPUTS.policy' })], ['policy']],
  ])('a fanned-out loop command whose caller %s', async (_shape, hostNodes, expected) => {
    const result = expandWorkflowIncludes(
      mapOf(
        wf('block', [loopOn('land')], { pack, inputs: blockInputs }),
        wf('inner', [fanOutOf({ policy: '$INPUTS.policy' })], {
          pack,
          inputs: { policy: { required: false } },
        }),
        wf('host', hostNodes, { pack: { ...pack, settings: missingDefault } })
      ),
      commandBodies([['land', 'read $INPUTS.policy first']])
    );
    expect(result.errors).toHaveLength(0);
    const host = result.workflows.get('host');
    expect(host?.pack?.fileSettingReads).toEqual(expected);
    // The start refuses the missing pack default only when the run would read it.
    const cwd = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-fan-out-reads-')));
    const start =
      host === undefined
        ? undefined
        : resolveRunStartInputs({ root: cwd }, { root: cwd }, host, undefined);
    if (expected.length === 0) await expect(start).resolves.toBeDefined();
    else await expect(start).rejects.toBeInstanceOf(FileSettingError);
  });

  test('an included loop command whose caller passes a file does not read the setting', () => {
    expect(
      readsOf(
        mapOf(
          wf('block', [loopOn('land')], { pack, inputs: blockInputs }),
          wf('host', [{ id: 'inc', include: 'block', with: { policy: './fixed.md' } }], { pack })
        ),
        [['land', 'read $INPUTS.policy first']]
      )
    ).toMatchObject({ host: [] });
  });

  test('a command body it cannot read counts as reading every file setting', () => {
    expect(
      readsOf(mapOf(wf('commanded', [{ id: 'a', command: 'gone' }], { pack })), [['gone', null]])
    ).toEqual({ commanded: ['brief', 'policy'] });
  });
});
