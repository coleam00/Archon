import { describe, expect, test } from 'bun:test';
import { itemFate } from './completed-outcome';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkflowNodeType } from '@archon/paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import { parsePackBindings } from './pack-bindings';
import { expandWorkflowIncludes } from './include-expander';
import { mapOf, wf } from './include-expander.fixtures';
import {
  bindingWorkflowNames,
  buildPackGraph,
  declaredStops,
  type InstalledArrow,
  packGraphSchema,
  packWorkflowIdentities,
} from './pack-graph';
import { packBindingRefusals, selfStartRefusal } from './pack-binding-rule';
import {
  packAsksSettledBindingSchema,
  packFireBindingSchema,
  packEventBindingSchema,
  packRunEndedBindingSchema,
} from './schemas/pack-bindings';

function decide(values: string[]) {
  return {
    id: 'decide',
    bash: 'true',
    output_format: {
      type: 'object',
      properties: { outcome: { type: 'string', enum: values } },
      required: ['outcome'],
    },
  };
}

function stage(name: string, values: string[], asks = false, waits = false) {
  return wf(name, [decide(values)], {
    returns: 'decide',
    result: {
      outcome: 'outcome',
      ...(asks ? { asks: 'asks' } : {}),
      ...(waits ? { waits: 'waits' } : {}),
    },
  });
}

function stages(...workflows: ReturnType<typeof wf>[]) {
  const { workflows: expanded, errors } = expandWorkflowIncludes(mapOf(...workflows));
  expect(errors).toEqual([]);
  return [...expanded.values()];
}

function runEnded(workflow: string, from: string, outcome: string) {
  return packRunEndedBindingSchema.parse({
    workflow,
    resource: workflow,
    overlap: 'queue',
    run_ended: { workflow: from, outcome },
  });
}

function installed(
  from: string,
  outcome: string,
  to: string,
  id: string,
  problems: string[] = [],
  startsStep = true
): InstalledArrow {
  return {
    file: `/home/triggers/${id}.json`,
    sourceInstanceId: id,
    resource: to,
    capacity: null,
    from: { stage: from, outcome },
    launchWorkflow: to,
    linked: null,
    problems,
    startsStep,
  };
}

const partOfOrder = { kind: 'part_of', holder: 'to' } as const;
/** A link as an installed file's arrow carries it, reading no entries. */
const noEntries = <T extends object>(link: T) => ({ ...link, entries: {} });

type GraphInput = Parameters<typeof buildPackGraph>[0];

/** A graph over `staged`, every one of them discoverable, with no discovery errors. */
function graphOf(
  staged: ReturnType<typeof stages>,
  rest: Pick<GraphInput, 'declared' | 'installed'> & Partial<GraphInput>
) {
  return buildPackGraph({
    packKey: 'chain',
    stages: staged,
    workflows: staged,
    discoveryErrors: [],
    ...rest,
  });
}

const plain = (id: string, dependsOn: string[] = []) => ({
  id,
  kind: 'bash' as WorkflowNodeType,
  dependsOn,
  loopGroup: null as string | null,
  blocks: [] as { include: string; workflow: string }[],
  fanOut: null,
});

describe('a pack graph', () => {
  test('lists every stage and arrow, each active or declared, and the outcomes nothing leaves', () => {
    const graph = graphOf(
      stages(
        stage('a', ['ready', 'park']),
        stage('b', ['done', 'stuck'], true),
        stage('c', ['shipped'], false, true)
      ),
      {
        declared: {
          'b-after-a': runEnded('b', 'a', 'ready'),
          'c-after-b': runEnded('c', 'b', 'done'),
        },
        installed: [installed('a', 'ready', 'b', 'file-b')],
      }
    );

    expect(graph.stages.map(s => s.name)).toEqual(['a', 'b', 'c']);
    expect(graph.arrows).toEqual([
      {
        from: { stage: 'a', outcome: 'ready' },
        to: 'b',
        linked: null,
        active: true,
        declared: { binding: 'b-after-a', problems: [] },
        installed: { file: '/home/triggers/file-b.json', sourceInstanceId: 'file-b', problems: [] },
      },
      {
        from: { stage: 'b', outcome: 'done' },
        to: 'c',
        linked: null,
        active: false,
        declared: { binding: 'c-after-b', problems: [] },
        installed: null,
      },
    ]);
    // An inactive arrow starts nothing, so its outcome is reported with the true dead ends.
    expect(
      graph.stages.map(s => [
        s.name,
        s.asks,
        s.waits,
        s.outcome?.values.filter(v => v.startsNothing).map(v => v.value),
      ])
    ).toEqual([
      ['a', false, false, ['park']],
      ['b', true, false, ['done', 'stuck']],
      ['c', false, true, ['shipped']],
    ]);
  });

  test('stages come in the order work flows through them, whatever order they were found in', () => {
    const answered = packAsksSettledBindingSchema.parse({
      workflow: 'close',
      resource: 'close',
      overlap: 'queue',
      asks_settled: { workflow: 'check', settled: 'answered', option: 'drop' },
    });
    // Found alphabetically. Work enters at `intake`, which a later stage also leads back to,
    // and `close` starts only on an answer.
    const found = stages(
      stage('build', ['built']),
      stage('check', ['pass', 'again'], true),
      stage('close', ['closed']),
      stage('intake', ['ready'])
    );
    const declared = {
      'check-after-build': runEnded('check', 'build', 'built'),
      'intake-again': runEnded('intake', 'check', 'again'),
      'build-after-intake': runEnded('build', 'intake', 'ready'),
      dropped: answered,
    };
    const order = (bindings: GraphInput['declared']) =>
      graphOf(found, { declared: bindings, installed: [] }).stages.map(s => s.workflow);

    // Every stage but `close` is on the cycle, so only a binding that starts one says where
    // work enters.
    const enter = packFireBindingSchema.parse({
      workflow: 'intake',
      resource: 'intake',
      overlap: 'queue',
    });
    expect(order({ ...declared, enter })).toEqual(['intake', 'build', 'check', 'close']);
    // Work flows through a stage a binding starts or an arrow touches; a workflow of the pack
    // that only other workflows call is not one.
    const withHelper = graphOf(
      stages(
        stage('build', ['built']),
        stage('check', ['pass', 'again'], true),
        stage('close', ['closed']),
        stage('intake', ['ready']),
        stage('lint', ['ok'])
      ),
      {
        declared: { ...declared, enter },
        installed: [],
      }
    );
    expect(withHelper.entries).toEqual([{ binding: 'enter', kind: 'fire', stage: 'intake' }]);
    expect(withHelper.stages.map(s => [s.workflow, s.entry, s.inFlow])).toEqual([
      ['intake', true, true],
      ['build', false, true],
      ['check', false, true],
      ['close', false, true],
      ['lint', false, false],
    ]);
    // Without the cycle, the stage no arrow leads to is the entry.
    const { 'intake-again': _back, ...chain } = declared;
    expect(order(chain)).toEqual(['intake', 'build', 'check', 'close']);
  });

  test('a linked arrow places its stage in flow, but not in the order work flows through', () => {
    // An observing stage started only on the holder of a part_of link: when a member ends, and
    // when a member that is itself an order reports. A linked arrow places it in flow, as any
    // arrow does. It starts work on other items, so it says nothing of where the ended run's
    // item goes next: `report` comes after the stages the item flows through, though it is
    // found first and `a`'s first binding leads to it.
    const report = wf('report', [decide(['reported'])], {
      returns: 'decide',
      result: { outcome: 'outcome' },
      observes: true,
    });
    const linked = (from: string, outcome: string) =>
      packRunEndedBindingSchema.parse({
        workflow: 'report',
        resource: 'report',
        overlap: 'queue',
        run_ended: { workflow: from, outcome, linked: partOfOrder },
        inputs: { member: { item: 'key' } },
      });
    const enter = packFireBindingSchema.parse({ workflow: 'a', resource: 'a', overlap: 'queue' });
    const graph = graphOf(
      stages(report, stage('a', ['done']), stage('b', ['done']), stage('c', ['done'])),
      {
        declared: {
          enter,
          'report-after-a': linked('a', 'done'),
          'b-after-a': runEnded('b', 'a', 'done'),
          'c-after-b': runEnded('c', 'b', 'done'),
          'report-after-report': linked('report', 'reported'),
        },
        installed: [],
      }
    );
    expect(graph.stages.map(s => [s.workflow, s.inFlow, s.observes])).toEqual([
      ['a', true, false],
      ['b', true, false],
      ['c', true, false],
      ['report', true, true],
    ]);
    // Once the item's own stages are placed, linked arrows still order the rest: a stage only
    // a linked arrow reaches comes before the stages its own item flows on to.
    const crossing = graphOf(stages(stage('d', ['done']), report, stage('a', ['done'])), {
      declared: {
        enter,
        'report-after-a': linked('a', 'done'),
        'd-after-report': runEnded('d', 'report', 'reported'),
      },
      installed: [],
    });
    expect(crossing.stages.map(s => s.workflow)).toEqual(['a', 'report', 'd']);
  });

  test('an asks arrow is active with its file and declared, inactive without one', () => {
    const asks = (workflow: string, from: string, settled: 'answered' | 'withdrawn') =>
      packAsksSettledBindingSchema.parse({
        workflow,
        resource: workflow,
        overlap: 'queue',
        asks_settled: { workflow: from, settled, checkout: 'asking-run' },
      });
    const graph = graphOf(stages(stage('a', ['ready'], true), stage('b', ['done'])), {
      declared: {
        'a-answered': asks('a', 'a', 'answered'),
        'b-withdrawn': asks('b', 'a', 'withdrawn'),
      },
      installed: [
        {
          file: '/home/triggers/answered.json',
          sourceInstanceId: 'answered',
          resource: 'r',
          capacity: null,
          from: { stage: 'a', settled: 'answered' },
          launchWorkflow: 'a',
          linked: null,
          problems: [],
          startsStep: true,
        },
      ],
    });
    expect(graph.arrows.map(a => [a.from, a.to, a.active])).toEqual([
      [{ stage: 'a', settled: 'answered' }, 'a', true],
      [{ stage: 'a', settled: 'withdrawn' }, 'b', false],
    ]);
    // An asks arrow starts on answers, not on an outcome.
    expect(graph.stages[0]?.outcome?.values).toEqual([
      { value: 'ready', startsNothing: true, ends: false, stops: true },
    ]);
  });

  test('an asks binding that lists options is one arrow per option, each matched by its own file', () => {
    const graph = graphOf(stages(stage('a', ['ready'], true), stage('b', ['done'])), {
      declared: {
        'b-after-a': packAsksSettledBindingSchema.parse({
          workflow: 'b',
          resource: 'b',
          overlap: 'queue',
          asks_settled: { workflow: 'a', settled: 'answered', option: ['replan', 'send-back'] },
        }),
      },
      installed: [
        {
          file: '/home/triggers/replan.json',
          sourceInstanceId: 'replan',
          resource: 'r',
          capacity: null,
          from: { stage: 'a', settled: 'answered', option: 'replan' },
          launchWorkflow: 'b',
          linked: null,
          problems: [],
          startsStep: true,
        },
      ],
    });
    expect(graph.arrows.map(a => [a.from, a.active])).toEqual([
      [{ stage: 'a', settled: 'answered', option: 'replan' }, true],
      [{ stage: 'a', settled: 'answered', option: 'send-back' }, false],
    ]);
  });

  test("a stage serves its asks' options, each with its label, then the reserved other", () => {
    const asking = wf('a', [decide(['ready'])], {
      returns: 'decide',
      result: {
        outcome: 'outcome',
        asks: 'asks',
        options: [
          { id: 'land', label: 'merge it', does: 'Merges it', cost: 'None' },
          { id: 'drop', does: 'Drops it', cost: 'The work' },
        ],
      },
    });
    const graph = graphOf(stages(asking, stage('b', ['done'], true)), {
      declared: undefined,
      installed: [],
    });
    expect(graph.stages.find(s => s.name === 'a')?.options).toEqual([
      { id: 'land', label: 'merge it', does: 'Merges it', cost: 'None' },
      { id: 'drop', does: 'Drops it', cost: 'The work' },
      {
        id: 'other',
        label: 'Other',
        does: 'None of these. The answer text says what to do instead.',
      },
    ]);
    // A stage whose asks write their own options declares none.
    expect(graph.stages.find(s => s.name === 'b')?.options).toBeNull();
  });

  test('an outcome spelled like a settlement is never matched by an asks arrow', () => {
    const graph = graphOf(stages(stage('a', ['asks:answered'], true), stage('b', ['done'])), {
      declared: { 'b-after-a': runEnded('b', 'a', 'asks:answered') },
      installed: [
        {
          file: '/home/triggers/asks.json',
          sourceInstanceId: 'asks',
          resource: 'r',
          capacity: null,
          from: { stage: 'a', settled: 'answered' },
          launchWorkflow: 'b',
          linked: null,
          problems: [],
          startsStep: true,
        },
      ],
    });
    expect(graph.arrows.map(a => [a.from, a.active])).toEqual([
      [{ stage: 'a', outcome: 'asks:answered' }, false],
      [{ stage: 'a', settled: 'answered' }, true],
    ]);
    expect(graph.stages[0]?.outcome?.values).toEqual([
      { value: 'asks:answered', startsNothing: true, ends: false, stops: true },
    ]);
  });

  test('an installed pack resolves plain binding names to its own stages, never to another pack', () => {
    // Two installed packs share the authored stage names `plan` and `build`.
    const first = stages(stage('acme/first:plan', ['ready']), stage('acme/first:build', ['done']));
    const declared = { build: runEnded('build', 'plan', 'ready') };
    const own = packWorkflowIdentities(
      first.map(s => s.name),
      { ...declared, gone: runEnded('gone', 'plan', 'ready') }
    );
    expect([...own].sort()).toEqual(['acme/first:build', 'acme/first:gone', 'acme/first:plan']);
    // A completion compares names exactly, so the other pack's ends are not this pack's.
    expect(own.has('acme/second:plan') || own.has('acme/second:build')).toBe(false);

    const graph = graphOf(first, {
      declared,
      installed: [
        installed('acme/first:plan', 'ready', 'acme/first:build', 'own'),
        // A genuine cross-pack arrow: it starts one of this pack's stages.
        installed('acme/second:plan', 'ready', 'acme/first:build', 'into-first'),
      ],
    });
    expect(
      graph.arrows.map(a => [a.from.stage, a.to, a.active, a.declared?.binding ?? null])
    ).toEqual([
      ['acme/first:plan', 'acme/first:build', true, 'build'],
      ['acme/second:plan', 'acme/first:build', true, null],
    ]);
    expect(graph.arrows[0]?.declared?.problems).toEqual([]);
  });

  test('a trigger file the pack does not declare is an active arrow with no declaration', () => {
    const graph = graphOf(stages(stage('a', ['ready'])), {
      declared: undefined,
      installed: [installed('a', 'ready', 'elsewhere', 'hand-written')],
    });
    expect(graph.arrows).toEqual([
      {
        from: { stage: 'a', outcome: 'ready' },
        to: 'elsewhere',
        linked: null,
        active: true,
        declared: null,
        installed: {
          file: '/home/triggers/hand-written.json',
          sourceInstanceId: 'hand-written',
          problems: [],
        },
      },
    ]);
    expect(graph.stages[0]?.outcome?.values).toEqual([
      { value: 'ready', startsNothing: false, ends: false, stops: false },
    ]);
  });

  test('a linked trigger file is never the declared same-item arrow it shares stages with', () => {
    const graph = graphOf(stages(stage('a', ['ready']), stage('b', ['done'])), {
      declared: { 'b-after-a': runEnded('b', 'a', 'ready') },
      installed: [{ ...installed('a', 'ready', 'b', 'order'), linked: noEntries(partOfOrder) }],
    });
    expect(graph.arrows.map(arrow => [arrow.active, arrow.declared?.binding ?? null])).toEqual([
      [false, 'b-after-a'],
      [true, null],
    ]);
  });

  test('a declared linked binding is the installed file with the same link, and only that one', () => {
    const declared = packRunEndedBindingSchema.parse({
      workflow: 'b',
      resource: 'b',
      overlap: 'queue',
      run_ended: { workflow: 'a', outcome: 'ready', linked: partOfOrder },
    });
    const graph = graphOf(stages(stage('a', ['ready']), stage('b', ['done'])), {
      declared: { 'order-after-member': declared },
      installed: [
        installed('a', 'ready', 'b', 'same-item'),
        { ...installed('a', 'ready', 'b', 'order'), linked: noEntries(partOfOrder) },
        {
          ...installed('a', 'ready', 'b', 'depends'),
          linked: noEntries({ kind: 'depends_on', holder: 'to' } as const),
        },
      ],
    });
    expect(
      graph.arrows.map(arrow => [arrow.installed?.file ?? null, arrow.declared?.binding ?? null])
    ).toEqual([
      ['/home/triggers/order.json', 'order-after-member'],
      ['/home/triggers/same-item.json', null],
      ['/home/triggers/depends.json', null],
    ]);
  });

  test('an arrow shows the items a linked binding names and the inputs read from each entry', () => {
    const named = { ...partOfOrder, items: '/start' };
    const declared = packRunEndedBindingSchema.parse({
      workflow: 'b',
      resource: 'b',
      overlap: 'queue',
      run_ended: { workflow: 'a', outcome: 'ready', linked: named },
      inputs: { brief: { entry: '/brief' }, parent: { item: 'key' } },
    });
    const declaredOnly = graphOf(stages(stage('a', ['ready']), stage('b', ['done'])), {
      declared: { 'order-after-split': declared },
      installed: [],
    });
    // Inactive: what the declaration maps.
    expect(declaredOnly.arrows.map(arrow => arrow.linked)).toEqual([
      { ...named, entries: { brief: '/brief' } },
    ]);

    const graph = graphOf(stages(stage('a', ['ready']), stage('b', ['done'])), {
      declared: { 'order-after-split': declared },
      installed: [
        { ...installed('a', 'ready', 'b', 'every-holder'), linked: noEntries(partOfOrder) },
        // Another entry pointer is still the declared arrow, shown as the file maps it.
        {
          ...installed('a', 'ready', 'b', 'named'),
          linked: { ...named, entries: { brief: '/summary' } },
        },
      ],
    });
    expect(
      graph.arrows.map(arrow => [
        arrow.installed?.file ?? null,
        arrow.declared?.binding ?? null,
        arrow.linked,
      ])
    ).toEqual([
      [
        '/home/triggers/named.json',
        'order-after-split',
        { ...named, entries: { brief: '/summary' } },
      ],
      // Without the same items it is not the declared arrow.
      ['/home/triggers/every-holder.json', null, noEntries(partOfOrder)],
    ]);
  });

  test('an installed arrow the run preflight refuses starts nothing', () => {
    const graph = graphOf(stages(stage('a', ['ready']), stage('b', ['done'])), {
      declared: undefined,
      installed: [installed('a', 'ready', 'b', 'broken', ["input 'x' reads 'y'"])],
    });
    expect(graph.arrows[0]).toMatchObject({
      active: true,
      installed: { problems: ["input 'x' reads 'y'"] },
    });
    expect(graph.stages[0]?.outcome?.values).toEqual([
      { value: 'ready', startsNothing: true, ends: false, stops: true },
    ]);
  });

  test('a stage that returns an include reads its outcome and nodes through the block', () => {
    const review = wf(
      'review',
      [
        { id: 'look', bash: 'true' },
        { ...decide(['approve', 'reject']), depends_on: ['look'] },
      ],
      { returns: 'decide' }
    );
    const deliver = wf(
      'deliver',
      [
        { id: 'build', bash: 'true' },
        { id: 'check', include: 'review', depends_on: ['build'] },
      ],
      { returns: 'check', result: { outcome: 'outcome' } }
    );
    const graph = graphOf(
      stages(review, deliver).filter(s => s.name === 'deliver'),
      { declared: undefined, installed: [] }
    );

    const [only] = graph.stages;
    expect(only?.returns).toBe('check__decide');
    expect(only?.outcome).toEqual({
      field: 'outcome',
      form: 'enum',
      values: [
        { value: 'approve', startsNothing: true, ends: false, stops: true },
        { value: 'reject', startsNothing: true, ends: false, stops: true },
      ],
    });
    const blocks = [{ include: 'check', workflow: 'review' }];
    expect(only?.nodes).toEqual([
      plain('build'),
      { ...plain('check__look', ['build']), blocks },
      { ...plain('check__decide', ['check__look']), blocks },
    ]);
  });

  test('a loop lists its body, nested groups and included blocks under their step names', () => {
    const pr = wf('pr', [
      { id: 'open', bash: 'true' },
      { id: 'publish', bash: 'true', depends_on: ['open'] },
    ]);
    const loop = (nodes: unknown[]) => ({ until_bash: 'false', max_iterations: 2, nodes });
    const deliver = wf('deliver', [
      { id: 'start', bash: 'true' },
      {
        id: 'rounds',
        depends_on: ['start'],
        loop: loop([
          { id: 'build', bash: 'true' },
          { id: 'pr', include: 'pr', depends_on: ['build'] },
          { id: 'inner', depends_on: ['pr'], loop: loop([{ id: 'check', bash: 'true' }]) },
        ]),
      },
    ]);
    const graph = graphOf(
      stages(pr, deliver).filter(s => s.name === 'deliver'),
      { declared: undefined, installed: [] }
    );

    const blocks = [{ include: 'rounds.pr', workflow: 'pr' }];
    const inRounds = (id: string, dependsOn: string[] = []) => ({
      ...plain(`rounds.${id}`, dependsOn),
      loopGroup: 'rounds',
    });
    expect(graph.stages[0]?.nodes).toEqual([
      plain('start'),
      { ...plain('rounds', ['start']), kind: 'loop_group', maxIterations: 2 },
      inRounds('build'),
      { ...inRounds('pr__open', ['rounds.build']), blocks },
      { ...inRounds('pr__publish', ['rounds.pr__open']), blocks },
      { ...inRounds('inner', ['rounds.pr__publish']), kind: 'loop_group', maxIterations: 2 },
      { ...plain('rounds.inner.check'), loopGroup: 'rounds.inner' },
    ]);
  });

  test('an include nothing gates is still a block of its steps, first in a workflow or a loop body', () => {
    const pr = wf('pr', [{ id: 'open', bash: 'true' }]);
    const deliver = wf('deliver', [
      { id: 'first', include: 'pr' },
      {
        id: 'rounds',
        depends_on: ['first'],
        loop: {
          until_bash: 'false',
          max_iterations: 2,
          nodes: [{ id: 'pr', include: 'pr' }],
        },
      },
    ]);
    const graph = graphOf(
      stages(pr, deliver).filter(s => s.name === 'deliver'),
      { declared: undefined, installed: [] }
    );
    expect(graph.stages[0]?.nodes.map(n => [n.id, n.blocks])).toEqual([
      ['first__open', [{ include: 'first', workflow: 'pr' }]],
      ['rounds', []],
      ['rounds.pr__open', [{ include: 'rounds.pr', workflow: 'pr' }]],
    ]);
  });

  test("each node's kind names what it does, not the engine discriminator", () => {
    const deliver = wf('deliver', [
      { id: 'sh', bash: 'true' },
      { id: 'ts', script: 'console.log(1)', runtime: 'bun' },
      { id: 'ask', prompt: 'hi' },
      { id: 'cmd', command: 'review' },
      { id: 'stop', cancel: 'done' },
      { id: 'pause', depends_on: ['stop'], wait: { until: '2030-01-01T00:00:00Z' } },
      { id: 'child', depends_on: ['pause'], workflow: 'other' },
      {
        id: 'rounds',
        loop: {
          until_bash: 'false',
          max_iterations: 2,
          nodes: [{ id: 'body', bash: 'true' }],
        },
      },
    ]);
    const graph = graphOf(stages(deliver), { declared: undefined, installed: [] });
    expect(graph.stages[0]?.nodes.map(n => [n.id, n.kind])).toEqual([
      ['sh', 'bash'],
      ['ts', 'script'],
      ['ask', 'prompt'],
      ['cmd', 'command'],
      ['stop', 'cancel'],
      ['pause', 'wait'],
      ['child', 'workflow'],
      ['rounds', 'loop_group'],
      ['rounds.body', 'bash'],
    ]);
  });

  test('a fan-out include stays one node, and its body is listed once under its workflow', () => {
    const fan = (id: string, include: string, dependsOn: string) => ({
      id,
      include,
      depends_on: [dependsOn],
      fan_out: { items: '$list.output', as: 'x' },
    });
    const inner = wf('inner', [{ id: 'leaf', bash: 'true' }]);
    const body = wf('body', [{ id: 'list', bash: 'echo []' }, fan('more', 'inner', 'list')]);
    const deliver = wf('deliver', [
      { id: 'list', bash: 'echo []' },
      fan('fan', 'body', 'list'),
      fan('again', 'body', 'fan'),
    ]);
    const all = stages(inner, body, deliver);
    const graph = graphOf(
      all.filter(s => s.name === 'deliver'),
      { declared: undefined, installed: [], workflows: all }
    );

    const fanned = (id: string, dependsOn: string, workflow: string) => ({
      ...plain(id, [dependsOn]),
      kind: 'compose_fan_out' as const,
      fanOut: { workflow },
    });
    expect(graph.stages[0]?.nodes).toEqual([
      plain('list'),
      fanned('fan', 'list', 'body'),
      fanned('again', 'fan', 'body'),
    ]);
    expect(graph.fanOutBlocks).toEqual([
      { workflow: 'body', nodes: [plain('list'), fanned('more', 'list', 'inner')] },
      { workflow: 'inner', nodes: [plain('leaf')] },
    ]);
  });

  test('a stage with a boolean outcome ends with succeeded or failed', () => {
    const check = wf(
      'check',
      [
        {
          id: 'decide',
          bash: 'true',
          output_format: {
            type: 'object',
            properties: { green: { type: 'boolean' } },
            required: ['green'],
          },
        },
      ],
      { returns: 'decide', result: { outcome: 'green' } }
    );
    const graph = graphOf(stages(check, stage('next', ['done'])), {
      declared: undefined,
      installed: [installed('check', 'succeeded', 'next', 'on-green')],
    });
    expect(graph.stages[0]?.outcome).toEqual({
      field: 'green',
      form: 'boolean',
      values: [
        { value: 'succeeded', startsNothing: false, ends: false, stops: false },
        { value: 'failed', startsNothing: true, ends: false, stops: true },
      ],
    });
  });

  test('an outcome stops its item unless it ends it, its stage observes, or a step starts on it', () => {
    const review = wf('review', [decide(['close', 'not_ready', 'ready', 'advise'])], {
      returns: 'decide',
      result: { outcome: 'outcome', ends: ['close'] },
    });
    const shadow = wf('shadow', [decide(['agree', 'disagree'])], {
      returns: 'decide',
      result: { outcome: 'outcome' },
      observes: true,
    });
    const staged = stages(
      review,
      shadow,
      stage('build', ['done']),
      stage('host', ['open'], false, true)
    );
    const declared = {
      'build-after-review': runEnded('build', 'review', 'ready'),
      // Starts only an observing stage, which moves nothing on.
      'shadow-after-review': runEnded('shadow', 'review', 'advise'),
      // Starts on linked items, so it starts nothing on the ended run's own item.
      'build-linked': packRunEndedBindingSchema.parse({
        workflow: 'build',
        resource: 'build',
        overlap: 'queue',
        run_ended: { workflow: 'review', outcome: 'not_ready', linked: partOfOrder },
      }),
    };
    const graph = graphOf(staged, {
      declared,
      installed: [
        installed('review', 'ready', 'build', 'file-build'),
        // The check resolved the file's target as a workflow that observes its item.
        installed('review', 'advise', 'shadow', 'file-shadow', [], false),
      ],
    });

    // Stages come in flow order, so each is found by name.
    const reviewed = graph.stages.find(stage => stage.workflow === 'review');
    const shadowed = graph.stages.find(stage => stage.workflow === 'shadow');
    expect(reviewed?.outcome?.values).toEqual([
      { value: 'close', startsNothing: true, ends: true, stops: false },
      { value: 'not_ready', startsNothing: true, ends: false, stops: true },
      { value: 'ready', startsNothing: false, ends: false, stops: false },
      { value: 'advise', startsNothing: false, ends: false, stops: true },
    ]);
    expect(shadowed?.observes).toBe(true);
    expect(shadowed?.outcome?.values.map(v => v.stops)).toEqual([false, false]);
    // Read from the declared bindings alone, as `archon validate workflows` reads them.
    // A stage that can leave a wait stops its item only when a run leaves none.
    expect(graph.stages[3]?.outcome?.values.map(v => v.stops)).toEqual([true]);
    const enter = (workflow: string) =>
      packFireBindingSchema.parse({ workflow, resource: workflow, overlap: 'queue' });
    expect(
      declaredStops('chain', staged, {
        ...declared,
        'review-fire': enter('review'),
        'host-fire': enter('host'),
      })
    ).toEqual([
      { stage: 'review', outcome: 'not_ready', unless: [] },
      { stage: 'review', outcome: 'advise', unless: [] },
      { stage: 'build', outcome: 'done', unless: [] },
      { stage: 'host', outcome: 'open', unless: ['waits'] },
    ]);
  });

  test('declared stops are of the stages a binding starts, whatever its kind, not of one it only reads', () => {
    const names = ['source', 'fired', 'evented', 'settled', 'linked', 'by-hand'];
    const staged = stages(...names.map(name => stage(name, ['done'])));
    const base = (workflow: string) => ({ workflow, resource: workflow, overlap: 'queue' });
    const declared = {
      fired: packFireBindingSchema.parse(base('fired')),
      evented: packEventBindingSchema.parse({
        ...base('evented'),
        event: { kind: 'issue.comment' },
      }),
      settled: packAsksSettledBindingSchema.parse({
        ...base('settled'),
        asks_settled: { workflow: 'source', settled: 'answered' },
      }),
      linked: packRunEndedBindingSchema.parse({
        ...base('linked'),
        run_ended: { workflow: 'source', outcome: 'done', linked: partOfOrder },
      }),
    };
    expect(declaredStops('chain', staged, declared).map(stop => stop.stage)).toEqual([
      'fired',
      'evented',
      'settled',
      'linked',
    ]);
    expect(declaredStops('chain', staged, undefined)).toEqual([]);
  });

  test('a stated stop is not reported, and still stops the item', () => {
    const review = wf('review', [decide(['reject', 'forgotten'])], {
      returns: 'decide',
      result: { outcome: 'outcome', stops: ['reject'] },
    });
    const staged = stages(review);
    const starts = packFireBindingSchema.parse({
      workflow: 'review',
      resource: 'review',
      overlap: 'queue',
    });
    expect(declaredStops('chain', staged, { review: starts }).map(stop => stop.outcome)).toEqual([
      'forgotten',
    ]);
    // The graph and the completing run both read `itemFate`, which the statement does not change.
    expect(itemFate(review, 'reject', { asks: false, waits: false })).toBe('stops');
    const graph = graphOf(staged, { declared: undefined, installed: [] });
    expect(graph.stages[0]?.outcome?.values.map(value => value.stops)).toEqual([true, true]);
  });

  test('every discovery error is listed, so a missing stage is visible', () => {
    const graph = graphOf(stages(stage('a', ['ready'])), {
      declared: undefined,
      installed: [],
      discoveryErrors: [
        {
          filename: 'b.yaml',
          workflowName: 'b',
          error: "include target 'nope' not found",
          errorType: 'validation_error',
        },
      ],
    });
    expect(graph.discoveryErrors).toEqual([
      { filename: 'b.yaml', workflowName: 'b', error: "include target 'nope' not found" },
    ]);
  });

  test('a reader on this schema keeps reading a graph that gained fields it does not know', () => {
    const graph = graphOf(stages(stage('a', ['ready'])), { declared: undefined, installed: [] });
    const newer = {
      ...graph,
      loaded: [],
      otherCopies: [],
      document: null,
      metricViews: null,
      groups: [],
      capacity: [],
      settings: [],
      settingsFile: { path: '.archon/packs/chain.yaml', read: true, problems: [] },
      unreadTriggerFiles: [],
      rules: [],
      timerRulesRead: true,
      laterField: 1,
      stages: graph.stages.map(s => ({ ...s, laterField: true })),
    };
    expect(packGraphSchema.safeParse(newer).success).toBe(true);
  });
});

describe('bindingWorkflowNames', () => {
  test('lists every workflow a binding names, as pack bindings resolves them', () => {
    const event = packEventBindingSchema.parse({
      workflow: 'build',
      resource: 'build',
      overlap: 'queue',
      event: { kind: 'issue.comment' },
      limit: { starts: 2, reset_on: 'plan' },
      wake: { workflow: 'review', wait: 'answer', about: 'subject.number' },
    });
    expect(bindingWorkflowNames(event)).toEqual(['build', 'plan', 'review']);
    const settled = packAsksSettledBindingSchema.parse({
      workflow: 'build',
      resource: 'build',
      overlap: 'queue',
      asks_settled: { workflow: 'triage', settled: 'answered' },
    });
    expect(bindingWorkflowNames(settled)).toEqual(['build', 'triage']);
  });
});

describe("a pack's bindings checked statically", () => {
  const trackTempRoot = trackTempRoots();

  test('refuse only what the manifest does not list, and no unlisted workflow without a manifest', async () => {
    const dir = trackTempRoot(await mkdtemp(join(tmpdir(), 'pack-bindings-manifest-')));
    await mkdir(join(dir, '.pack'));
    // `plan` is listed though no workflow file exists: loading it is not this rule's business.
    // `triage` is named in two fields, and refused once.
    await writeFile(
      join(dir, '.pack', 'pack.yaml'),
      'bindings:\n  plan-after-triage:\n    workflow: plan\n    resource: plan\n    overlap: queue\n    limit: { starts: 2, reset_on: triage }\n    run_ended: { workflow: triage, outcome: done }\n'
    );
    // Without a manifest a directory is a pack only when discovery loaded stages from it, and
    // its bindings may name any workflow: `triage` is no stage, and is not refused.
    expect(await packBindingRefusals(dir, [])).toBeUndefined();
    expect(await packBindingRefusals(dir, ['plan'], 'factory')).toEqual({
      key: 'factory',
      refusals: [],
    });
    await writeFile(
      join(dir, 'archon-plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        kind: 'workflow-pack',
        name: 'factory',
        description: 'd',
        entrypoints: { plan: 'plan/plan.yaml' },
      })
    );
    expect(await packBindingRefusals(dir, [])).toEqual({
      key: 'factory',
      refusals: [
        {
          message:
            "Binding 'plan-after-triage' names workflow 'triage', which pack 'factory' does not provide.",
          hint: expect.stringContaining('entrypoints its archon-plugin.json lists'),
        },
      ],
    });
  });

  test('an invalid manifest is unreadable, with one message that names each bad field in a line', async () => {
    const dir = trackTempRoot(await mkdtemp(join(tmpdir(), 'pack-bindings-manifest-')));
    await writeFile(
      join(dir, 'archon-plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        kind: 'workflow-pack',
        name: 'Hello Pack',
        description: 'd',
        entrypoints: { hello: 'hello.yaml' },
      })
    );
    const found = await packBindingRefusals(dir, []);
    if (found === undefined || !('unreadable' in found)) throw new Error('the manifest was read');
    const { message, hint } = found.unreadable;
    expect(message).toMatch(/^Invalid .*archon-plugin\.json: name: .*; entrypoints\.hello: .*$/);
    expect(hint).not.toContain('bind one of them');
  });

  test('refuse a same-item restart of the workflow whose end fires it, once per outcome, but not a linked one', async () => {
    const dir = trackTempRoot(await mkdtemp(join(tmpdir(), 'pack-bindings-self-start-')));
    await mkdir(join(dir, '.pack'));
    await writeFile(
      join(dir, 'archon-plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        kind: 'workflow-pack',
        name: 'factory',
        description: 'd',
        entrypoints: { land: 'land/land.yaml' },
      })
    );
    const declare = (runEnded: string) =>
      writeFile(
        join(dir, '.pack', 'pack.yaml'),
        `bindings:\n  land-after-land-moved:\n    workflow: land\n    resource: land\n    overlap: queue\n    run_ended: ${runEnded}\n`
      );
    await declare('{ workflow: land, outcome: [moved, done] }');
    expect(await packBindingRefusals(dir, [])).toEqual({
      key: 'factory',
      refusals: ['moved', 'done'].map(outcome => ({
        hint: expect.stringContaining('run_ended.linked'),
        message: `Binding 'land-after-land-moved' (outcome '${outcome}'): binding starts 'land', the workflow whose end fires it: each run that completes with '${outcome}' starts another on the same item`,
      })),
    });
    await declare('{ workflow: land, outcome: moved, linked: { kind: depends_on, holder: from } }');
    expect(await packBindingRefusals(dir, [])).toEqual({ key: 'factory', refusals: [] });
  });

  test('refuse a same-item restart in a pack without a manifest, resolved against its stages', async () => {
    const dir = trackTempRoot(await mkdtemp(join(tmpdir(), 'pack-bindings-self-start-bare-')));
    await mkdir(join(dir, '.pack'));
    const declare = (runEnded: string) =>
      writeFile(
        join(dir, '.pack', 'pack.yaml'),
        `bindings:\n  land-after-land:\n    workflow: land\n    resource: land\n    overlap: queue\n    run_ended: ${runEnded}\n`
      );
    await declare('{ workflow: land, outcome: moved }');
    expect(await packBindingRefusals(dir, ['land'], 'kit')).toEqual({
      key: 'kit',
      refusals: [
        {
          hint: expect.stringContaining('run_ended.linked'),
          message:
            "Binding 'land-after-land' (outcome 'moved'): binding starts 'land', the workflow whose end fires it: each run that completes with 'moved' starts another on the same item",
        },
      ],
    });
    await declare('{ workflow: land, outcome: moved, linked: { kind: depends_on, holder: from } }');
    expect(await packBindingRefusals(dir, ['land'], 'kit')).toEqual({ key: 'kit', refusals: [] });
  });
});

describe('selfStartRefusal', () => {
  test('names the end or failure that fires a same-item restart, and spares a linked one', () => {
    expect(
      selfStartRefusal('land', 'land', { kind: 'run_ended', outcome: 'moved', linked: false })
    ).toBe(
      "binding starts 'land', the workflow whose end fires it: each run that completes with 'moved' starts another on the same item"
    );
    expect(selfStartRefusal('land', 'land', { kind: 'run_failed' })).toBe(
      "binding starts 'land', the workflow whose failure fires it: each run that fails starts another on the same item"
    );
    expect(
      selfStartRefusal('land', 'land', { kind: 'run_ended', outcome: 'moved', linked: true })
    ).toBeUndefined();
    expect(selfStartRefusal('land', 'plan', { kind: 'run_failed' })).toBeUndefined();
  });
});

describe('limit_used_up bindings', () => {
  test('buildPackGraph shows limit_used_up arrow and parsePackBindings rejects cyclic limit_used_up', () => {
    const valid = parsePackBindings(
      {
        'build-after-review': {
          workflow: 'build',
          resource: 'build',
          overlap: 'queue',
          limit: { starts: 2, reset_on: 'plan' },
          run_ended: { workflow: 'review', outcome: 'return' },
        },
        'escalate-on-limit': {
          workflow: 'escalate',
          resource: 'escalate',
          overlap: 'queue',
          limit_used_up: { limit: 'build-after-review' },
        },
      },
      msg => {
        throw new Error(msg);
      }
    );
    const graph = buildPackGraph({
      packKey: 'kit',
      stages: [
        {
          name: 'build',
          returns: undefined,
          result: undefined,
          nodes: [],
          pack: { key: 'kit', workflow: 'build', source: 'project' },
          observes: undefined,
          display: undefined,
        },
        {
          name: 'review',
          returns: undefined,
          result: undefined,
          nodes: [],
          pack: { key: 'kit', workflow: 'review', source: 'project' },
          observes: undefined,
          display: undefined,
        },
        {
          name: 'escalate',
          returns: undefined,
          result: undefined,
          nodes: [],
          pack: { key: 'kit', workflow: 'escalate', source: 'project' },
          observes: undefined,
          display: undefined,
        },
      ],
      declared: valid,
      installed: [],
      workflows: [],
      discoveryErrors: [],
    });
    expect(graph.arrows).toContainEqual(
      expect.objectContaining({
        from: { stage: 'build', limit: 'build-after-review' },
        to: 'escalate',
        active: false,
      })
    );

    expect(() =>
      parsePackBindings(
        {
          'build-after-review': {
            workflow: 'build',
            resource: 'build',
            overlap: 'queue',
            limit: { starts: 2, reset_on: 'plan' },
            run_ended: { workflow: 'review', outcome: 'return' },
          },
          'loop-on-limit': {
            workflow: 'review',
            resource: 'review',
            overlap: 'queue',
            limit_used_up: { limit: 'build-after-review' },
          },
        },
        msg => {
          throw new Error(msg);
        }
      )
    ).toThrow(/restart without end/);
  });
});
