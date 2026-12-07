import { describe, test, expect } from 'bun:test';
import { DEFAULT_CHAT_MODEL_OPTIONS } from '../packages/cli/src/commands/setup-model-options';
import { parsePiModelRef } from '../packages/providers/src/community/pi/model-ref';
import { catalogModelId } from '../packages/web/src/experiments/console/lib/model-options';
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

describe('catalog lookup uses the model ID that Pi runs', () => {
  test.each([
    'google/gemini',
    '  openrouter / Qwen/Model  ',
    'openrouter\t/\tQwen / Model\n',
    'google-vertex/ /Nested',
  ])('%j', value => {
    const parsed = parsePiModelRef(value);
    if (!parsed) throw new Error(`Expected a valid Pi reference: ${value}`);
    expect(catalogModelId('pi', value)).toBe(`${parsed.provider}/${parsed.modelId}`);
  });

  test.each(['codex', 'custom-provider'])('%s keeps its model ID opaque', agentId => {
    expect(catalogModelId(agentId, '  Vendor / Qwen / Model  ')).toBe('Vendor / Qwen / Model');
  });
});
