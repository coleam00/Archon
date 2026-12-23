// @archon-test-isolated
import { describe, expect, it } from 'bun:test';
import type { WorkflowDefinition } from './schemas';
import { isValidCommandName } from './command-validation';
import {
  formatPackagedResourceReference,
  parsePackagedResourceReference,
  qualifyWorkflowResources,
} from './packaged-workflow';

const owner = { source: 'project' as const, pack: 'author-pack', workflow: 'workflow-x' };

describe('packaged workflow resource qualification (#2527)', () => {
  it('qualifies command, loop command, and loop-group named resources', () => {
    const workflow = {
      name: 'test',
      description: 'test',
      nodes: [
        { id: 'command', kind: 'agent', source: { kind: 'command', name: 'review' } },
        {
          id: 'loop',
          kind: 'loop',
          loop: { prompt: 'again', command: 'iterate', max_iterations: 2 },
        },
        {
          id: 'group',
          kind: 'loop_group',
          loop_group: {
            control: { max_iterations: 2 },
            nodes: [
              { id: 'child-command', kind: 'agent', source: { kind: 'command', name: 'child' } },
              { id: 'child-script', kind: 'exec', script: 'transform', runtime: 'bun' },
            ],
          },
        },
      ],
    } as unknown as WorkflowDefinition;

    qualifyWorkflowResources(workflow, owner);
    const command = workflow.nodes[0] as { source: { name: string } };
    const loop = workflow.nodes[1] as { loop: { command: string } };
    const group = workflow.nodes[2];
    if (group?.kind !== 'loop_group') throw new Error('Expected the group');
    const [childCommand, childScript] = group.loop_group.nodes;
    if (childCommand?.kind !== 'agent' || childCommand.source.kind !== 'command')
      throw new Error('Expected the command node');
    if (childScript?.kind !== 'exec') throw new Error('Expected the script node');
    expect(parsePackagedResourceReference(command.source.name)?.name).toBe('review');
    expect(parsePackagedResourceReference(loop.loop.command)?.name).toBe('iterate');
    expect(parsePackagedResourceReference(childCommand.source.name)?.name).toBe('child');
    expect(parsePackagedResourceReference(childScript.script)?.name).toBe('transform');
  });

  it('leaves inline scripts unchanged', () => {
    const workflow = {
      name: 'test',
      description: 'test',
      nodes: [{ id: 'script', kind: 'exec', script: 'console.log("inline")', runtime: 'bun' }],
    } as unknown as WorkflowDefinition;

    qualifyWorkflowResources(workflow, owner);
    expect((workflow.nodes[0] as { script: string }).script).toBe('console.log("inline")');
  });

  it('refuses to format an invalid packaged resource reference', () => {
    expect(() =>
      formatPackagedResourceReference(
        { source: 'project', pack: '..', workflow: 'workflow-x' },
        'review'
      )
    ).toThrow('Invalid packaged resource reference');
    expect(() => formatPackagedResourceReference(owner, '../review')).toThrow(
      'Invalid packaged resource reference'
    );
  });

  it('carries a grouped workflow folder as a valid command name, at most one group deep', () => {
    const grouped = { source: 'installed' as const, pack: 'kit', workflow: 'flows/main' };
    const reference = formatPackagedResourceReference(grouped, 'review');
    expect(isValidCommandName(reference)).toBe(true);
    expect(parsePackagedResourceReference(reference)).toEqual({ owner: grouped, name: 'review' });
    expect(() =>
      formatPackagedResourceReference({ ...grouped, workflow: 'a/b/c' }, 'review')
    ).toThrow('Invalid packaged resource reference');
    expect(parsePackagedResourceReference('__archon_pack__installed:kit:a:b:c::review')).toBeNull();
  });
});
