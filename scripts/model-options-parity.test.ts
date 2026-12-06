import { describe, test, expect } from 'bun:test';
import { DEFAULT_CHAT_MODEL_OPTIONS } from '../packages/cli/src/commands/setup-model-options';
import tierDefaults from '../packages/workflows/src/defaults/tier-defaults.json';

// The CLI setup picker can run before credentials are ready to query a catalog.
describe('setup suggestions name the built-in tier models', () => {
  for (const provider of ['claude', 'codex'] as const) {
    test(provider, () => {
      const tierModels = Object.values(tierDefaults[provider]).map(tier => tier.model);
      expect(new Set(DEFAULT_CHAT_MODEL_OPTIONS[provider].map(option => option.value))).toEqual(
        new Set(tierModels)
      );
    });
  }
});
