// @archon-test-isolated
import type { ProviderModelCatalog } from '@archon/provider-contract';
import { providerRegistry } from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { describe, expect, test } from 'bun:test';
import { modelEffortIssue } from './run-model-efforts';

registerBuiltinProviders();

describe('modelEffortIssue', () => {
  const tier = { kind: 'tier', name: 'large' } as const;
  const pairing = { provider: 'claude', model: 'm', effort: 'max' } as const;
  const listed = (reasoningLevels?: string[]): ProviderModelCatalog => ({
    state: 'models',
    models: [{ id: 'm', label: 'M', ...(reasoningLevels ? { reasoningLevels } : {}) }],
  });

  test('names the binding, model, effort and offered levels when the model reports others', () => {
    expect(modelEffortIssue(providerRegistry, tier, pairing, listed(['low', 'high']))).toEqual({
      kind: 'effort-not-offered',
      binding: tier,
      ...pairing,
      offered: ['low', 'high'],
      field: 'effort',
    });
    expect(
      modelEffortIssue(providerRegistry, tier, { ...pairing, effort: 'high' }, listed(['high']))
    ).toBeUndefined();
  });

  test('refuses only on proof', () => {
    for (const catalog of [
      { state: 'failed', reason: 'down' },
      { state: 'unsupported' },
      { state: 'not_connected' },
      undefined,
      listed(),
      listed([]),
    ] satisfies (ProviderModelCatalog | undefined)[]) {
      expect(modelEffortIssue(providerRegistry, tier, pairing, catalog)).toBeUndefined();
    }
    const manual = { ...pairing, model: 'manual-id' };
    expect(modelEffortIssue(providerRegistry, tier, manual, listed(['low']))).toBeUndefined();
  });
});
