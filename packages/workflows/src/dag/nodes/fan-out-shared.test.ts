import { describe, expect, it } from 'bun:test';
import { composeFanOutNodeSchema, workflowNodeSchema } from '../../schemas';
import { fanOutOutcome } from '../../schemas/fan-out-outcome';
import { buildInstanceSnapshots } from '../../fan-out-identity';
import { OutputRefError } from '../../output-ref';
import type { ChildWorkflowOutcome } from '../child-run';
import type { ShellInputContext } from '../references';
import { makeInputScope } from '../../test-utils';
import { joinComposeOutcomes } from './compose-fan-out/compose-fan-out-join';
import { joinFanOutOutcomes } from './workflow/fan-out-join';
import {
  resolveFanOutItems,
  resolveFanOutStaticInputs,
  type FanOutJoinResult,
} from './fan-out-shared';

function context(): ShellInputContext {
  return {
    workflowRun: {
      id: 'parent',
      user_message: 'request',
    },
    inputs: makeInputScope({
      flag: true,
      bag: { count: 2 },
      areas: ['a', { v: 1 }],
      listText: '["a","b"]',
      prose: 'private value',
    }),
    artifactsDir: '/artifacts',
    stateDir: '/state',
    baseBranch: 'dev',
    docsDir: '/docs',
    nodeOutputs: new Map([
      ['list', { state: 'completed', output: '[1,{"v":true}]' }],
      [
        'data',
        { state: 'completed', output: '{"value":[1,2]}', structuredOutput: { value: [1, 2] } },
      ],
    ]),
    loopBodyScopes: [],
  };
}

const workflowNode = workflowNodeSchema.parse({ id: 'fan', kind: 'workflow', workflow: 'child' });
const composeNode = composeFanOutNodeSchema.parse({
  id: 'fan',
  kind: 'compose_fan_out',
  include: 'block',
  fan_out: { items: '$list.output', as: 'item' },
});

for (const node of [workflowNode, composeNode]) {
  describe(`${node.kind} shared resolution`, () => {
    it('resolves array output and empty arrays', () => {
      expect(resolveFanOutItems(node, context(), { items: '$list.output' })).toEqual({
        items: [1, { v: true }],
      });
      expect(resolveFanOutItems(node, context(), { items: '[]' })).toEqual({ items: [] });
    });

    it('resolves a run input that holds a list, or the JSON text of one', () => {
      expect(resolveFanOutItems(node, context(), { items: '$INPUTS.areas' })).toEqual({
        items: ['a', { v: 1 }],
      });
      expect(resolveFanOutItems(node, context(), { items: '$INPUTS.listText' })).toEqual({
        items: ['a', 'b'],
      });
    });

    it('gives an unknown input the message other fields give', () => {
      expect(resolveFanOutItems(node, context(), { items: '$INPUTS.area' })).toEqual({
        error:
          "fan_out.items on 'fan' could not be resolved to a JSON array: " +
          "Unknown input '$INPUTS.area'. Did you mean $INPUTS.areas?",
      });
    });

    it('names an input that is not a list, and quotes none of its text', () => {
      expect(resolveFanOutItems(node, context(), { items: '$INPUTS.bag' })).toEqual({
        error:
          "fan_out.items on 'fan' resolved to object, not a JSON array. '$INPUTS.bag' must give a JSON array.",
      });
      expect(resolveFanOutItems(node, context(), { items: '$INPUTS.prose' })).toEqual({
        error:
          "fan_out.items on 'fan' resolved to text that is not a JSON array. '$INPUTS.prose' must give a JSON array.",
      });
    });

    it('names the reference of text that is not JSON, and quotes none of it', () => {
      const ctx = context();
      ctx.nodeOutputs.set('text', { state: 'completed', output: 'private value' });
      const resolved = resolveFanOutItems(node, ctx, { items: '$text.output' });
      expect(resolved).toEqual({ error: expect.stringContaining("'$text.output'") });
      expect(JSON.stringify(resolved)).not.toContain('private');
    });

    it('keeps the non-array error including the source expression', () => {
      expect(resolveFanOutItems(node, context(), { items: '$data.output' })).toEqual({
        error:
          "fan_out.items on 'fan' resolved to object, not a JSON array. '$data.output' must give a JSON array.",
      });
    });

    it('keeps field-reference errors instead of silently producing no items', () => {
      const detail = new OutputRefError('missing', 'items', 'unknown-node', {
        reference: '$missing.output.items',
        candidates: [],
      }).message;
      expect(resolveFanOutItems(node, context(), { items: '$missing.output.items' })).toEqual({
        error: `fan_out.items on 'fan' could not be resolved to a JSON array: ${detail}`,
      });
    });

    it('resolves typed literals, whole references, inputs and text templates', () => {
      expect(resolveFanOutStaticInputs(node, context())).toEqual({ inputs: {} });
      expect(
        resolveFanOutStaticInputs(
          {
            ...node,
            with: {
              flag: false,
              count: 3,
              nil: null,
              array: [1],
              object: { x: true },
              whole: '$data.output',
              input: '$INPUTS.bag',
              bool: '$INPUTS.flag',
              text: 'branch=$BASE_BRANCH; flag=$INPUTS.flag; list=$list.output',
            },
          },
          context()
        )
      ).toEqual({
        inputs: {
          flag: false,
          count: 3,
          nil: null,
          array: [1],
          object: { x: true },
          whole: { value: [1, 2] },
          input: { count: 2 },
          bool: true,
          text: 'branch=dev; flag=true; list=[1,{"v":true}]',
        },
      });
    });

    it('refuses the static inputs when a plain value reads a skipped node (#8609)', () => {
      const ctx = context();
      ctx.nodeOutputs.set('sk', {
        state: 'skipped',
        output: '',
        cause: { kind: 'condition', expr: 'false' },
      });
      expect(resolveFanOutStaticInputs({ ...node, with: { plan: '$sk.output' } }, ctx)).toEqual({
        error: expect.stringContaining(
          "binding 'plan' reads '$sk.output', but node 'sk' did not run"
        ),
      });
    });

    it('keeps unknown whole output references lenient and field references strict', () => {
      expect(
        resolveFanOutStaticInputs({ ...node, with: { value: '$missing.output' } }, context())
      ).toEqual({ inputs: { value: '' } });
      const detail = new OutputRefError('missing', 'value', 'unknown-node', {
        reference: '$missing.output.value',
        candidates: [],
      }).message;
      expect(
        resolveFanOutStaticInputs({ ...node, with: { value: '$missing.output.value' } }, context())
      ).toEqual({
        error: `fan_out 'with:' on 'fan' could not be resolved: ${detail}`,
      });
    });
  });
}

for (const error of ['supplied error', undefined, '']) {
  for (const kind of ['workflow', 'compose'] as const) {
    it(`${kind} join preserves ordered values and failure markers with error ${JSON.stringify(error)}`, () => {
      const outcomes = [
        {
          status: 'completed',
          childRunId: 'ok',
          output: '{"value":1}',
          structuredOutput: { value: 1 },
        },
        { status: 'failed', childRunId: 'bad', error },
        { status: 'cancelled', childRunId: 'cancelled', error },
        { status: 'completed', childRunId: 'text', output: 'plain text' },
      ] satisfies ChildWorkflowOutcome[];
      const slots = fanOutOutcome([
        { index: 0, outcome: 'completed', child_run_id: 'ok' },
        { index: 1, outcome: 'failed', child_run_id: 'bad', error: 'failed' },
        { index: 2, outcome: 'cancelled_unattributed', child_run_id: 'cancelled' },
        { index: 3, outcome: 'completed', child_run_id: 'text' },
      ]).slots;
      const expected = (noun: string): Extract<FanOutJoinResult, { status: 'completed' }> => ({
        status: 'completed',
        elements: [
          { value: 1 },
          { archon_failed: true, error: error ?? `${noun} failed`, status: 'failed' },
          { archon_failed: true, error: error ?? `${noun} cancelled`, status: 'cancelled' },
          'plain text',
        ],
        unfinished: 2,
      });
      const actual =
        kind === 'workflow'
          ? joinFanOutOutcomes('parent', workflowNode, 'all_done', outcomes, slots)
          : joinComposeOutcomes(
              composeNode,
              'all_done',
              buildInstanceSnapshots([0, 1, 2, 3]),
              outcomes.map(o => ({ ...o, output: o.output ?? '' })),
              () => undefined
            );
      expect(actual).toEqual(expected(kind === 'workflow' ? 'child' : 'instance'));
    });
  }
}

for (const kind of ['workflow', 'compose'] as const) {
  it(`${kind} join keeps a text-only result that looks like JSON as text`, () => {
    const outcomes = [
      { status: 'completed', childRunId: 'text', output: '{"v":1}' },
    ] satisfies ChildWorkflowOutcome[];
    const actual =
      kind === 'workflow'
        ? joinFanOutOutcomes(
            'parent',
            workflowNode,
            'all_done',
            outcomes,
            fanOutOutcome([{ index: 0, outcome: 'completed', child_run_id: 'text' }]).slots
          )
        : joinComposeOutcomes(
            composeNode,
            'all_done',
            buildInstanceSnapshots([0]),
            outcomes,
            () => undefined
          );
    expect(actual).toEqual({ status: 'completed', elements: ['{"v":1}'], unfinished: 0 });
  });
}

for (const kind of ['workflow', 'compose'] as const) {
  for (const join of ['all_done', 'all_success'] as const) {
    const joinOf = (outcomes: (ChildWorkflowOutcome & { status: 'completed' })[]) =>
      kind === 'workflow'
        ? joinFanOutOutcomes(
            'parent',
            workflowNode,
            join,
            outcomes,
            fanOutOutcome(
              outcomes.map((o, index) => ({
                index,
                outcome: 'completed' as const,
                child_run_id: o.childRunId,
              }))
            ).slots
          )
        : joinComposeOutcomes(
            composeNode,
            join,
            buildInstanceSnapshots(outcomes.map((_, index) => index)),
            outcomes.map(o => ({ ...o, output: o.output ?? '' })),
            () => undefined
          );

    it(`${kind} join (${join}) refuses a child whose structured output forges the failure marker`, () => {
      const forged = { archon_failed: true, error: 'not really', status: 'failed' };
      const actual = joinOf([
        { status: 'completed', childRunId: 'ok', output: 'fine' },
        {
          status: 'completed',
          childRunId: 'forger',
          output: JSON.stringify(forged),
          structuredOutput: forged,
        },
      ]);
      expect(actual).toMatchObject({ status: 'failed', failureKind: 'output_contract' });
      const error = (actual as { error: string }).error;
      expect(error).toContain(kind === 'workflow' ? 'child 1 (run forger)' : 'instance ');
      expect(error).toContain('archon_failed');
    });

    it(`${kind} join (${join}) keeps the key below the top level and in text`, () => {
      const nested = { result: { archon_failed: true } };
      const actual = joinOf([
        { status: 'completed', childRunId: 'a', output: '{}', structuredOutput: nested },
        { status: 'completed', childRunId: 'b', output: '{"archon_failed":true}' },
        {
          status: 'completed',
          childRunId: 'c',
          output: '{"archon_failed":false}',
          structuredOutput: { archon_failed: false },
        },
      ]);
      expect(actual).toEqual({
        status: 'completed',
        elements: [nested, '{"archon_failed":true}', { archon_failed: false }],
        unfinished: 0,
      });
    });
  }
}

describe('both fan-out kinds join the same slot outcomes the same way', () => {
  // A completed slot with JSON text, a failed slot, and a completed slot with no output.
  const outcomes = [
    { status: 'completed', childRunId: 'child-a', output: '{"a":1}' },
    { status: 'failed', childRunId: 'child-b', error: 'boom' },
    { status: 'completed', childRunId: 'child-c' },
  ] satisfies ChildWorkflowOutcome[];
  const slots = fanOutOutcome([
    { index: 0, outcome: 'completed', child_run_id: 'child-a' },
    { index: 1, outcome: 'failed', child_run_id: 'child-b', error: 'boom' },
    { index: 2, outcome: 'completed', child_run_id: 'child-c' },
  ]).slots;
  const snapshots = buildInstanceSnapshots(['a', 'b', 'c']);
  const join = (join: 'all_done' | 'all_success') => ({
    workflow: joinFanOutOutcomes('parent', workflowNode, join, outcomes, slots),
    compose: joinComposeOutcomes(
      composeNode,
      join,
      snapshots,
      outcomes.map(o => ({ ...o, output: o.output ?? '' })),
      () => undefined
    ),
  });

  it('all_done completes with a marker in the failed slot and counts it unfinished', () => {
    const { workflow, compose } = join('all_done');
    const expected: FanOutJoinResult = {
      status: 'completed',
      elements: ['{"a":1}', { archon_failed: true, error: 'boom', status: 'failed' }, ''],
      unfinished: 1,
    };
    expect(workflow).toEqual(expected);
    expect(compose).toEqual(expected);
  });

  it('all_success fails on the failed slot', () => {
    const { workflow, compose } = join('all_success');
    expect(workflow).toMatchObject({ status: 'failed', failureKind: 'child_failed' });
    expect(compose).toMatchObject({ status: 'failed', failureKind: 'child_failed' });
  });

  it('all_success names the first unfinished slot when several did not complete', () => {
    const twoBad = [
      { status: 'completed', childRunId: 'child-a', output: 'ok' },
      { status: 'failed', childRunId: 'child-b', error: 'first cause' },
      { status: 'cancelled', childRunId: 'child-c', error: 'second cause' },
    ] satisfies ChildWorkflowOutcome[];
    const verdicts = [
      joinFanOutOutcomes(
        'parent',
        workflowNode,
        'all_success',
        twoBad,
        fanOutOutcome([
          { index: 0, outcome: 'completed', child_run_id: 'child-a' },
          { index: 1, outcome: 'failed', child_run_id: 'child-b', error: 'first cause' },
          { index: 2, outcome: 'cancelled_unattributed', child_run_id: 'child-c' },
        ]).slots
      ),
      joinComposeOutcomes(
        composeNode,
        'all_success',
        snapshots,
        twoBad.map(o => ({ ...o, output: o.output ?? '' })),
        () => undefined
      ),
    ];
    for (const verdict of verdicts) {
      expect(verdict).toMatchObject({ status: 'failed', failureKind: 'child_failed' });
      const { error } = verdict as { error: string };
      expect(error).toContain('first cause');
      expect(error).not.toContain('second cause');
    }
  });

  it('a composed instance with ambiguous work blocks either join before it reduces', () => {
    for (const joinKind of ['all_done', 'all_success'] as const) {
      expect(
        joinComposeOutcomes(
          composeNode,
          joinKind,
          snapshots,
          [
            { status: 'completed', output: 'ok' },
            { status: 'ambiguous', output: '', error: 'still running?' },
            { status: 'failed', output: '', error: 'boom' },
          ],
          () => undefined
        )
      ).toMatchObject({ status: 'failed', failureKind: 'unknown', error: 'still running?' });
    }
  });
});
