import { describe, test, expect } from 'bun:test';
import { expandWorkflowIncludes } from './include-expander';
import type { WorkflowDefinition } from './schemas';
import type { DagNode } from './schemas';
import { wf, mapOf, nodeById } from './include-expander.fixtures';
import { readWorkflowScopedFields } from './compiled-command';
import { collapseWorkflowScope, droppedByIncludes } from './include/workflow-scope';
import {
  readAuthoredWorkflowModel,
  resolveNodeModel,
  resolveWorkflowModelScope,
} from './node-model-resolution';
import { buildAiProfile } from './model-validation';

describe('expandWorkflowIncludes — where a workflow-level model: travels (#1764)', () => {
  const collapse = (w: WorkflowDefinition): DagNode[] =>
    expandWorkflowIncludes(mapOf(w)).workflows.get(w.name)!.nodes as DagNode[];

  test('travels to a node that declares no provider of its own', () => {
    const nodes = collapse({
      ...wf('w', [{ id: 'n', prompt: 'p' }]),
      provider: 'codex',
      model: 'gpt-5.6-sol',
    });
    expect(nodes[0]).toMatchObject({ provider: 'codex', model: 'gpt-5.6-sol' });
  });

  test('travels to a node that redundantly re-declares the SAME provider', () => {
    // The branch a regression would most plausibly drop, and a common authoring habit.
    const nodes = collapse({
      ...wf('w', [{ id: 'n', prompt: 'p', provider: 'codex' }]),
      provider: 'codex',
      model: 'gpt-5.6-sol',
    });
    expect(nodes[0]).toMatchObject({ provider: 'codex', model: 'gpt-5.6-sol' });
  });

  test('does NOT travel to a node that switches provider', () => {
    const nodes = collapse({
      ...wf('w', [{ id: 'n', prompt: 'p', provider: 'claude' }]),
      provider: 'codex',
      model: 'gpt-5.6-sol',
    });
    expect(nodes).toHaveLength(1);
    expect(nodes[0].model).toBeUndefined();
  });

  test('does NOT travel when the workflow declares a model but no provider — the known divergence', () => {
    // Pinned deliberately: the pre-collapse chain compared the node against the RESOLVED
    // workflow provider, so a tier resolving to `codex` DID reach a `provider: codex`
    // node. Load time cannot resolve tiers (they depend on the acting user's prefs), so
    // the model stays behind and the node uses its own provider's configured default.
    const nodes = collapse({
      ...wf('w', [{ id: 'n', prompt: 'p', provider: 'codex' }]),
      model: 'large',
    });
    expect(nodes[0]?.model).toBeUndefined();
    expect(nodes[0]?.provider).toBe('codex');
  });

  test('every other node-affecting field travels regardless of the node provider', () => {
    // `model` alone carries a provider condition, because it alone is a provider-specific
    // string the executor already refused to inherit across providers. `effort`/`sandbox`/
    // `betas`/`fallbackModel` had no such condition before the collapse and must
    // not gain one, or the collapse stops being behaviour-preserving.
    const nodes = collapse({
      ...wf('w', [{ id: 'n', prompt: 'p', provider: 'claude' }]),
      provider: 'codex',
      effort: 'high',
      sandbox: { enabled: true },
      betas: ['beta-x'],
      fallbackModel: 'fallback-1',
    });
    expect(nodes[0]).toMatchObject({
      effort: 'high',
      sandbox: { enabled: true },
      betas: ['beta-x'],
      fallbackModel: 'fallback-1',
    });
  });
});

describe('the run-owned fields an include drops', () => {
  const block = wf('block', [{ id: 'work', bash: 'true' }], {
    mutates_checkout: false,
    resource: { name: 'db' },
  });
  /** Each included workflow and its dropped fields, as reported on `host`. */
  const dropped = (host: WorkflowDefinition, ...others: WorkflowDefinition[]): unknown =>
    droppedByIncludes(host, mapOf(host, ...others)).map(entry => [
      entry.block,
      entry.fields.map(({ field }) => field),
    ]);

  test('one entry for a workflow included twice, however it is included', () => {
    const twice = wf('host', [
      { id: 'a', include: 'block' },
      { id: 'b', include: 'block', depends_on: ['a'] },
    ]);
    const inLoop = wf('host', [
      {
        id: 'rounds',
        loop: {
          nodes: [{ id: 'a', include: 'block' }],
          until_bash: 'true',
          max_iterations: 2,
        },
      },
    ]);
    const fanOut = wf('host', [
      { id: 'a', include: 'block', fan_out: { items: '["x"]', as: 'item' } },
    ]);
    for (const host of [twice, inLoop, fanOut])
      expect(dropped(host, block)).toEqual([['block', ['mutates_checkout', 'resource']]]);
  });

  test('a nested include is reported on the workflow that includes it', () => {
    const mid = wf('mid', [{ id: 'b', include: 'block' }], { budget: { max_work_units: 3 } });
    const host = wf('host', [{ id: 'm', include: 'mid' }]);
    expect(dropped(host, mid, block)).toEqual([['mid', ['budget']]]);
    expect(dropped(mid, host, block)).toEqual([['block', ['mutates_checkout', 'resource']]]);
  });

  test('a field the including workflow sets is its own decision, equal or not', () => {
    const host = wf('host', [{ id: 'a', include: 'block' }], { mutates_checkout: true });
    expect(dropped(host, block)).toEqual([['block', ['resource']]]);
  });

  test('dropping the value that applies anyway is not reported', () => {
    const plain = wf('plain', [{ id: 'work', bash: 'true' }], {
      mutates_checkout: true,
      observes: false,
    });
    expect(dropped(wf('host', [{ id: 'a', include: 'plain' }]), plain)).toEqual([]);
  });
});

describe('include-free workflow scope', () => {
  test('include-free workflows are collapsed too, so composition cannot change behaviour', () => {
    // There is no byte-for-byte fast path any more (#1764). Collapsing only workflows that
    // happen to contain an `include:` would make a workflow's own nodes resolve differently
    // depending on an unrelated authoring choice, which is the defect this fixes.
    const plain: WorkflowDefinition = {
      ...wf('plain', [
        { id: 'a', prompt: 'a' },
        { id: 'b', prompt: 'b', provider: 'codex' },
      ]),
      provider: 'pi',
      model: 'large',
    };
    const { workflows, errors } = expandWorkflowIncludes(mapOf(plain));
    expect(errors).toHaveLength(0);

    const expanded = workflows.get('plain')!;
    expect(expanded).not.toBe(plain);
    expect(expanded.provider).toBeUndefined();
    expect(expanded.model).toBeUndefined();
    expect(nodeById(expanded, 'a')).toMatchObject({ provider: 'pi', model: 'large' });
    // The node's own value always wins over the workflow's — and a node that switches
    // provider does NOT inherit the other provider's model string, matching what the
    // executor does with a workflow-level model today.
    expect(nodeById(expanded, 'b')).toMatchObject({ provider: 'codex' });
    expect(nodeById(expanded, 'b')?.model).toBeUndefined();
    // The input is never mutated — discovery hands the same object to display surfaces.
    expect(plain.provider).toBe('pi');
  });
});

describe('which nodes the workflow scope reaches, and the record of what it pushed', () => {
  const authored: WorkflowDefinition = {
    ...wf('w', [
      { id: 'a', prompt: 'a' },
      { id: 'b', prompt: 'b', effort: 'low' },
      { id: 'shell', bash: 'echo hi' },
    ]),
    provider: 'codex',
    model: 'gpt-5',
    effort: 'high',
  };

  test('a node that takes no AI turn gets none of the workflow fields', () => {
    const expanded = expandWorkflowIncludes(mapOf(authored)).workflows.get('w')!;
    const shell = nodeById(expanded, 'shell')!;
    expect(shell.provider).toBeUndefined();
    expect(shell.model).toBeUndefined();
    expect(shell.effort).toBeUndefined();
    expect(readWorkflowScopedFields(shell)).toEqual([]);
  });

  test('the record names exactly the fields pushed, never one the node wrote', () => {
    const expanded = expandWorkflowIncludes(mapOf(authored)).workflows.get('w')!;
    expect([...readWorkflowScopedFields(nodeById(expanded, 'a')!)].sort()).toEqual([
      'effort',
      'model',
      'provider',
    ]);
    expect([...readWorkflowScopedFields(nodeById(expanded, 'b')!)].sort()).toEqual([
      'model',
      'provider',
    ]);
  });

  test('collapsing a discovered workflow again changes nothing', () => {
    // The validator collapses at its entry, and the CLI hands it discovered workflows.
    const expanded = expandWorkflowIncludes(mapOf(authored)).workflows.get('w')!;
    const again = collapseWorkflowScope(expanded);
    expect(again.nodes).toEqual([...expanded.nodes]);
    for (const [index, node] of again.nodes.entries()) {
      expect(readWorkflowScopedFields(node)).toEqual(
        readWorkflowScopedFields(expanded.nodes[index]!)
      );
    }
    expect(readAuthoredWorkflowModel(again)).toEqual({ provider: 'codex', model: 'gpt-5' });
  });

  test('a loop node takes an AI turn, so it inherits the workflow model and its provider', () => {
    // The bash node is the negative control: it reaches no provider and inherits nothing.
    const aiProfile = buildAiProfile('claude', {
      repoAliases: { '@x': { provider: 'codex', model: 'gpt-5' } },
    });
    const expanded = expandWorkflowIncludes(
      mapOf({
        ...wf('loops', [
          {
            id: 'iterate',
            loop: {
              until_bash: 'true',
              max_iterations: 1,
              nodes: [{ id: 'step', prompt: 'Work' }],
            },
          },
          { id: 'shell', bash: 'echo hi' },
        ]),
        model: '@x',
      })
    ).workflows.get('loops')!;
    const scope = resolveWorkflowModelScope(expanded, 'claude', {}, aiProfile);

    const loop = nodeById(expanded, 'iterate')!;
    expect(loop.model).toBe('@x');
    expect(resolveNodeModel(loop, scope, {}, aiProfile)).toMatchObject({
      provider: 'codex',
      model: 'gpt-5',
    });
    expect(nodeById(expanded, 'shell')?.model).toBeUndefined();
  });
});
