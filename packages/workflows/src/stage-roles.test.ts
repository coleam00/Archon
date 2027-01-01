import { describe, expect, test } from 'bun:test';
import { providerRegistry } from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import type { WorkflowConfig } from './deps';
import { expandWorkflowIncludes } from './include-expander';
import { mapOf, wf } from './include-expander.fixtures';
import type { DagNode } from './schemas';
import type { ModelBindingLayer, RawAliasesConfig } from './schemas/model-binding';
import { resolveStageRoles, stageRoles } from './stage-roles';

registerBuiltinProviders();

const node = (id: string, model: unknown) => ({ id, prompt: 'Do it.', model });

function stage(nodes: unknown[], ...others: ReturnType<typeof wf>[]) {
  const { workflows, errors } = expandWorkflowIncludes(mapOf(wf('stage', nodes), ...others));
  expect(errors).toEqual([]);
  const found = workflows.get('stage');
  if (!found) throw new Error('the stage did not expand');
  return found;
}

const config = (fields: Partial<WorkflowConfig> = {}): WorkflowConfig => ({
  assistant: 'claude',
  assistants: { claude: {}, codex: {} },
  commands: {},
  ...fields,
});

const planner = (model: string): RawAliasesConfig => ({
  '@planner': { provider: 'claude', model },
});

describe('the roles of a stage', () => {
  test('are each alias list once, in a loop group and a fan-out body too; a plain tier is none', () => {
    const body = wf('body', [node('inner', '@lens')]);
    const { nodes } = stage(
      [
        node('judge', ['@judge', 'medium']),
        node('again', ['@judge', 'medium']),
        node('plain', 'small'),
        { id: 'list', bash: 'echo []' },
        {
          id: 'fan',
          include: 'body',
          depends_on: ['list'],
          fan_out: { items: '$list.output', as: 'x' },
        },
      ],
      body
    );

    // A loop as the loader resolves it, which is what the walk reads.
    const rounds: DagNode = {
      id: 'rounds',
      kind: 'loop_group',
      loop_group: {
        nodes: stage([node('write', ['@reviewer', '@writer', 'large'])]).nodes,
        until_bash: 'true',
        max_iterations: 2,
        fresh_context: true,
      },
    };

    expect(stageRoles([...nodes, rounds])).toEqual([
      { names: ['@judge'], fallback: 'medium' },
      { names: ['@lens'], fallback: null },
      { names: ['@reviewer', '@writer'], fallback: 'large' },
    ]);
  });

  const resolve = (
    model: unknown,
    file: Partial<WorkflowConfig>,
    user: RawAliasesConfig = {},
    run: RawAliasesConfig = {}
  ) =>
    resolveStageRoles(
      providerRegistry,
      stage([node('plan', model)]),
      config(file),
      { aliases: user },
      { aliases: run }
    ).map(role => role.resolution);

  // The merged file config says with `projectBindings` which names are the project's.
  test('resolve to the highest layer that sets them, and name it', () => {
    const list = ['@planner', 'large'];
    const project = { aliases: planner('p'), projectBindings: ['@planner'] };
    const by = (model: string, setBy: ModelBindingLayer) => [
      { provider: 'claude', model, uses: '@planner', setBy },
    ];
    expect(resolve(list, { aliases: planner('i') })).toEqual(by('i', 'install'));
    expect(resolve(list, project)).toEqual(by('p', 'project'));
    expect(resolve(list, project, planner('u'))).toEqual(by('u', 'user'));
    expect(resolve(list, project, planner('u'), planner('r'))).toEqual(by('r', 'run'));
  });

  test('set nowhere run on the tier they fall back to, or the tier that stands in for it', () => {
    expect(resolve(['@planner', 'large'], {})).toEqual([
      { provider: 'claude', model: 'opus', uses: 'large', setBy: 'built-in' },
    ]);
    // Without a default provider there are no built-in tiers, so `large` has only its neighbour.
    const small = { small: { provider: 'codex', model: 's' } };
    expect(resolve(['@planner', 'large'], { assistant: undefined, tiers: small })).toEqual([
      { provider: 'codex', model: 's', uses: 'small', setBy: 'install' },
    ]);
    expect(resolve(['@planner', 'some-model'], {})).toEqual([
      { provider: 'claude', model: 'some-model', uses: 'some-model', setBy: null },
    ]);
  });

  test('that no start could resolve say so', () => {
    expect(resolve('@planner', {})).toEqual([{ problem: expect.stringContaining('@planner') }]);
    const gone = { '@planner': { provider: 'gone', model: 'm' } };
    expect(resolve(['@planner', 'large'], { aliases: gone })).toEqual([
      { problem: expect.stringContaining('gone') },
    ]);
  });
});
