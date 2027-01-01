import { describe, expect, test } from 'bun:test';
import {
  attachCompiledLoopCommand,
  attachComposedBindings,
  attachComposedFanOutBody,
  attachComposedMeta,
  attachEngineAsks,
  attachForwardedFanOutWith,
  attachHomeMcpDirectory,
  attachWorkflowScopedFields,
  readCompiledLoopCommand,
  readComposedBindings,
  readComposedFanOutBody,
  readComposedMeta,
  readEngineAsks,
  readForwardedFanOutWith,
  readHomeMcpDirectory,
  readIncludeOutputAliases,
  readSessionArgument,
  readWorkflowScopedFields,
  setIncludeOutputAliases,
  setSessionArgument,
} from './compiled-command';
import { expandWorkflowIncludes } from './include-expander';
import { loopGroupNodes, mapOf, nodeById, wf } from './include-expander.fixtures';
import type { DagNode } from './schemas';

function bashNode(id: string): DagNode {
  return wf('scratch', [{ id, bash: 'true' }]).nodes[0] as DagNode;
}

function attachEveryValue(node: DagNode, fanOutBody: DagNode): void {
  attachCompiledLoopCommand(node, { prompt: 'compiled' });
  attachComposedBindings(node, { plan: 'bound' });
  setIncludeOutputAliases(node, { block: 'block__last' });
  attachHomeMcpDirectory(node, '/home/mcp');
  attachForwardedFanOutWith(node, ['tone']);
  attachComposedFanOutBody(node, [fanOutBody]);
  attachEngineAsks(node, { asks: {} });
  attachWorkflowScopedFields(node, ['model']);
  attachComposedMeta(node, {
    origin: 'author',
    nodeId: 'written',
    includes: ['first'],
    boundaries: [],
  });
  setSessionArgument(node, { include: 'use', input: 'session' });
}

describe('engine metadata', () => {
  test('every value survives three levels of including, in and out of a loop body', () => {
    const leaf = wf('leaf', [
      { id: 'n', bash: 'true' },
      {
        id: 'g',
        loop_group: { until_bash: 'true', max_iterations: 1, nodes: [{ id: 'm', bash: 'true' }] },
      },
    ]);
    const fanOutBody = bashNode('each');
    attachHomeMcpDirectory(fanOutBody, '/home/each');
    const [step, group] = leaf.nodes as DagNode[];
    attachEveryValue(step!, fanOutBody);
    attachEveryValue(loopGroupNodes(group)![0]!, fanOutBody);

    const { workflows, errors } = expandWorkflowIncludes(
      mapOf(
        leaf,
        wf('a', [{ id: 'l', include: 'leaf' }]),
        wf('b', [{ id: 'a', include: 'a' }]),
        wf('c', [{ id: 'b', include: 'b' }])
      )
    );
    expect(errors).toEqual([]);
    const expanded = workflows.get('c')!;
    const copies = [
      nodeById(expanded, 'b__a__l__n')!,
      loopGroupNodes(nodeById(expanded, 'b__a__l__g'))![0]!,
    ];

    for (const copy of copies) {
      expect(readCompiledLoopCommand(copy)).toEqual({ prompt: 'compiled' });
      expect(readComposedBindings(copy)).toEqual({ plan: 'bound' });
      expect(readIncludeOutputAliases(copy)).toEqual({ block: 'block__last' });
      expect(readHomeMcpDirectory(copy)).toBe('/home/mcp');
      expect(readForwardedFanOutWith(copy)).toEqual(['tone']);
      expect(readEngineAsks(copy)).toEqual({ asks: {} });
      expect(readWorkflowScopedFields(copy)).toEqual(['model']);
      // Each include adds itself to `includes`; where the step was written stays.
      expect(readComposedMeta(copy)).toMatchObject({ origin: 'author', nodeId: 'written' });
      expect(readSessionArgument(copy)).toEqual({ include: 'use', input: 'session' });
      const body = readComposedFanOutBody(copy)![0]!;
      expect(body).not.toBe(fanOutBody);
      expect(readHomeMcpDirectory(body)).toBe('/home/each');
    }
    expect(readComposedFanOutBody(copies[0]!)![0]).not.toBe(readComposedFanOutBody(copies[1]!)![0]);
  });

  test('a value attached to a spread of a step leaves the step itself unchanged', () => {
    const step = bashNode('n');
    attachHomeMcpDirectory(step, '/original');
    attachHomeMcpDirectory({ ...step }, '/changed');
    expect(readHomeMcpDirectory(step)).toBe('/original');
  });
});
