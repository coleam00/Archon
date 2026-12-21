import { beforeAll, describe, expect, test } from 'bun:test';
import type { MergedConfig } from '@archon/core';
import type { ProviderModelCatalog } from '@archon/provider-contract';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { buildAiProfile } from '@archon/workflows/model-validation';
import { checkModelEfforts } from './doctor-model-efforts';

beforeAll(() => {
  registerBuiltinProviders();
});

const config = { assistants: {} } as unknown as MergedConfig;
const aiProfile = buildAiProfile('claude', {
  globalTiers: { large: { provider: 'claude', model: 'm', effort: 'max' } },
});
const listing = (catalog: ProviderModelCatalog) => async () => catalog;

describe('checkModelEfforts', () => {
  test('fails a stored tier with the message run start refuses with', async () => {
    const check = await checkModelEfforts(
      { config, aiProfile },
      listing({
        state: 'models',
        models: [{ id: 'm', label: 'M', reasoningLevels: ['low', 'high'] }],
      })
    );
    expect(check).toEqual({
      label: 'Model efforts',
      status: 'fail',
      message:
        "Tier 'large' sets effort 'max' on claude model 'm', which the model does not offer. Offered: low, high. Change the effort or the model in Settings or with `archon ai tier set`.",
    });
  });

  test('a listing that could not be read warns, and none to read is not checked', async () => {
    const failed = await checkModelEfforts(
      { config, aiProfile },
      listing({ state: 'failed', reason: 'discovery is down' })
    );
    expect(failed).toMatchObject({
      status: 'warn',
      message: 'claude: could not list models: discovery is down',
    });
    const unsupported = await checkModelEfforts(
      { config, aiProfile },
      listing({ state: 'unsupported' })
    );
    expect(unsupported.status).toBe('pass');
    expect(unsupported.message).toContain('not checked (no listing): claude');
  });

  test('skips when nothing sets an effort', async () => {
    const check = await checkModelEfforts(
      { config, aiProfile: buildAiProfile('claude') },
      listing({ state: 'unsupported' })
    );
    expect(check.status).toBe('skip');
  });
});
