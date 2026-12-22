import { describe, expect, it } from 'bun:test';
import { planGraph, resolveWorkflow } from './graph-plan';
import type {
  AgentNode,
  AuthoredLoopGroupNode,
  AuthoredNode,
  DagNode,
  IncludeDirective,
  ResolvedWorkflow,
} from './schemas';

function node(id: string, depends_on?: string[]): AgentNode {
  return {
    id,
    kind: 'agent',
    source: { kind: 'command', name: id },
    ...(depends_on?.length ? { depends_on } : {}),
  };
}

function authoredGroup(id: string, nodes: AuthoredNode[]): AuthoredLoopGroupNode {
  return {
    id,
    kind: 'loop_group',
    loop_group: { until_bash: 'false', max_iterations: 1, fresh_context: false, nodes },
  };
}

describe('planGraph', () => {
  it('linear chain -> one node per layer', () => {
    const layers = planGraph([node('a'), node('b', ['a']), node('c', ['b'])]).layers;
    expect(layers).toHaveLength(3);
    expect(layers[0].map(n => n.id)).toEqual(['a']);
    expect(layers[1].map(n => n.id)).toEqual(['b']);
    expect(layers[2].map(n => n.id)).toEqual(['c']);
  });

  it('diamond: classify -> [investigate, plan] -> implement', () => {
    const layers = planGraph([
      node('classify'),
      node('investigate', ['classify']),
      node('plan', ['classify']),
      node('implement', ['investigate', 'plan']),
    ]).layers;
    expect(layers).toHaveLength(3);
    expect(layers[0].map(n => n.id)).toEqual(['classify']);
    expect(layers[1].map(n => n.id).sort()).toEqual(['investigate', 'plan']);
    expect(layers[2].map(n => n.id)).toEqual(['implement']);
  });

  it('orders the next layer by when each dependent becomes ready', () => {
    const plan = planGraph([
      node('a'),
      node('b'),
      node('joint', ['a', 'b']),
      node('only-b', ['b']),
      node('only-a', ['a']),
    ]);
    expect(plan.layers.map(layer => layer.map(item => item.id))).toEqual([
      ['a', 'b'],
      ['only-a', 'joint', 'only-b'],
    ]);
  });

  it('throws on a cyclic graph', () => {
    const cyclic = [node('a', ['b']), node('b', ['a'])];
    expect(() => planGraph(cyclic)).toThrow('Cycle detected');
  });

  it('self-referential node throws', () => {
    const selfRef = [node('a', ['a'])];
    expect(() => planGraph(selfRef)).toThrow('Cycle detected');
  });

  it('two independent chains share layers correctly', () => {
    const layers = planGraph([node('a'), node('b', ['a']), node('c'), node('d', ['c'])]).layers;
    expect(layers).toHaveLength(2);
    expect(layers[0].map(n => n.id).sort()).toEqual(['a', 'c']);
    expect(layers[1].map(n => n.id).sort()).toEqual(['b', 'd']);
  });

  it('records every sink in definition order', () => {
    const plan = planGraph([node('root'), node('left', ['root']), node('right', ['root'])]);
    expect(plan.sinks).toEqual(['left', 'right']);
  });

  it('attaches the complete plan to a resolved workflow', () => {
    const workflow = resolveWorkflow({
      name: 'representative',
      description: 'representative',
      nodes: [node('root'), node('left', ['root']), node('right', ['root'])],
    });

    expect(workflow.plan.layers.map(layer => layer.map(item => item.id))).toEqual([
      ['root'],
      ['left', 'right'],
    ]);
    expect(workflow.plan.sinks).toEqual(['left', 'right']);
    expect(workflow.nodes).toBe(workflow.plan.nodes);

    // biome-ignore lint/correctness/noConstantCondition: compile-time assertions that never run
    if (false) {
      // @ts-expect-error Resolved workflow nodes are immutable after planning.
      workflow.nodes.push(node('late'));
      // @ts-expect-error The plan exposes the same immutable node set.
      workflow.plan.nodes.splice(0, 1);
      // @ts-expect-error Planned layers cannot be mutated after construction.
      workflow.plan.layers[0]?.push(node('late'));
    }
  });

  it('does not let a typed caller pair a plan with another node set', () => {
    const first = resolveWorkflow({ name: 'first', description: 'first', nodes: [node('first')] });
    const second = resolveWorkflow({
      name: 'second',
      description: 'second',
      nodes: [node('second')],
    });

    // @ts-expect-error Object spread loses the factory-only resolved-workflow identity.
    const mismatched: ResolvedWorkflow = { ...first, nodes: second.nodes };
    expect(mismatched.plan.nodes).not.toBe(mismatched.nodes);
  });

  it('rejects an include directive that survived expansion and names it', () => {
    const include: IncludeDirective = { id: 'block', kind: 'include', include: 'child' };
    expect(() =>
      resolveWorkflow({ name: 'invalid', description: 'invalid', nodes: [include] })
    ).toThrow("include node 'block'");
  });

  it('rejects an include directive two loop groups deep and names it', () => {
    const include: IncludeDirective = { id: 'nested', kind: 'include', include: 'child' };
    const outer = authoredGroup('outer', [authoredGroup('inner', [include])]);
    expect(() =>
      resolveWorkflow({ name: 'invalid', description: 'invalid', nodes: [outer] })
    ).toThrow("include node 'nested'");
  });

  it('gives a loop body as DagNodes by type only once the workflow is resolved', () => {
    const authored = authoredGroup('group', [node('work')]);
    // @ts-expect-error An authored group may hold an include, so it is not a resolved node.
    const unresolved: DagNode = authored;
    const [group] = resolveWorkflow({ name: 'w', description: 'w', nodes: [unresolved] }).nodes;
    if (group?.kind !== 'loop_group') throw new Error('Expected the group');
    const body: readonly DagNode[] = group.loop_group.nodes;
    expect(body.map(item => item.id)).toEqual(['work']);
  });
});
