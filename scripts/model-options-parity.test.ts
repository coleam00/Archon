import { describe, test, expect } from 'bun:test';
import { curatedOptionsForAgent } from '../packages/web/src/experiments/console/lib/model-options';
import tierDefaults from '../packages/workflows/src/defaults/tier-defaults.json';

// The console cannot import the engine, so it keeps its own copy of the
// suggested models. Compare it with the built-in tier models as sets; each
// surface owns its own order and hints.
describe('console suggestions name the built-in tier models', () => {
  for (const provider of ['claude', 'codex'] as const) {
    test(provider, () => {
      const tierModels = Object.values(tierDefaults[provider]).map(tier => tier.model);
      expect(new Set(curatedOptionsForAgent(provider).map(option => option.value))).toEqual(
        new Set(tierModels)
      );
    });
  }
});
