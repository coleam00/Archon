import { describe, expect, test } from 'bun:test';
import { EFFORT_LADDER } from './effort';
import { findListedModel, offeredEffortLevels, type ProviderModelCatalog } from './information';

const catalog: ProviderModelCatalog = {
  state: 'models',
  models: [
    { id: 'narrow', label: 'Narrow', reasoningLevels: ['off', 'low', 'high'] },
    { id: 'empty', label: 'Empty', reasoningLevels: [] },
    { id: 'plain', label: 'Plain' },
  ],
};

describe('findListedModel', () => {
  test('finds a listed id, trimmed', () => {
    expect(findListedModel(catalog, ' narrow ')?.id).toBe('narrow');
  });

  test('finds nothing for an unlisted id or a catalog without models', () => {
    expect(findListedModel(catalog, 'manual-id')).toBeUndefined();
    expect(findListedModel(undefined, 'narrow')).toBeUndefined();
    for (const other of [
      { state: 'failed', reason: 'down' },
      { state: 'unsupported' },
      { state: 'not_connected' },
    ] satisfies ProviderModelCatalog[]) {
      expect(findListedModel(other, 'narrow')).toBeUndefined();
    }
  });
});

describe('offeredEffortLevels', () => {
  test('narrows the ladder to the reported levels and drops off-ladder ones', () => {
    expect(offeredEffortLevels(EFFORT_LADDER, findListedModel(catalog, 'narrow'))).toEqual([
      'low',
      'high',
    ]);
  });

  test('keeps the ladder for a model with no levels, empty levels, or none listed', () => {
    for (const id of ['empty', 'plain', 'manual-id']) {
      expect(offeredEffortLevels(EFFORT_LADDER, findListedModel(catalog, id))).toEqual(
        EFFORT_LADDER
      );
    }
  });
});
