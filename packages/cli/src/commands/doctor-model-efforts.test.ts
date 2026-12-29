import { beforeAll, describe, expect, test } from 'bun:test';
import type { MergedConfig } from '@archon/core';
import type { ProviderModelCatalog } from '@archon/provider-contract';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { UserAiPrefsError } from '@archon/workflows/base-ai-profile';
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
      fixes: ['Change the effort or the model in Settings or with `archon ai tier set`.'],
    });
  });

  test('a listing that failed or found no connection warns, as run start records it', async () => {
    const failed = await checkModelEfforts(
      { config, aiProfile },
      listing({ state: 'failed', reason: 'discovery is down' })
    );
    expect(failed).toMatchObject({
      status: 'warn',
      message: 'claude: not checked: discovery is down',
    });
    const disconnected = await checkModelEfforts(
      { config, aiProfile },
      listing({ state: 'not_connected' })
    );
    expect(disconnected).toMatchObject({
      status: 'warn',
      message: 'claude: not checked: the provider found no connection to list models with',
    });
  });

  test('a provider that cannot list its models is named, and nothing is counted as checked', async () => {
    const check = await checkModelEfforts({ config, aiProfile }, listing({ state: 'unsupported' }));
    expect(check).toMatchObject({
      status: 'skip',
      message: 'not checked (the provider cannot list its models): claude',
    });
  });

  test('a default model naming a tier without an effort is judged with the default effort, as run start does', async () => {
    const codex = {
      assistants: { codex: { model: 'large', modelReasoningEffort: 'max' } },
    } as unknown as MergedConfig;
    const check = await checkModelEfforts(
      { config: codex, aiProfile: buildAiProfile('codex') },
      listing({
        state: 'models',
        models: [{ id: 'gpt-6.1-sol', label: 'Sol', reasoningLevels: ['low', 'high'] }],
      })
    );
    expect(check).toEqual({
      label: 'Model efforts',
      status: 'fail',
      message:
        "assistants.codex.modelReasoningEffort sets effort 'max' on codex model 'gpt-6.1-sol', which the model does not offer. Offered: low, high. Change the effort or the model in `assistants.codex` in config.yaml.",
      fixes: ['Change the effort or the model in `assistants.codex` in config.yaml.'],
    });
  });

  test('a default model that does not resolve is left to Workflow providers, not thrown', async () => {
    const codex = {
      assistants: { codex: { model: 'large', modelReasoningEffort: 'max' } },
    } as unknown as MergedConfig;
    const unresolvable = [
      // No defaultAssistant, so tier 'large' has no provider to fall back on.
      buildAiProfile(undefined),
      // The user's binding for 'large' names a provider that is not installed.
      {
        ...buildAiProfile('claude'),
        unusableUserBindings: { large: new UserAiPrefsError({ uninstalled: 'foo' }, undefined) },
      },
    ];
    for (const aiProfile of unresolvable) {
      const check = await checkModelEfforts(
        { config: codex, aiProfile },
        listing({ state: 'unsupported' })
      );
      expect(check).toMatchObject({
        status: 'skip',
        message: 'no tier, alias or default sets an effort',
      });
    }
  });

  test('skips when nothing sets an effort', async () => {
    const check = await checkModelEfforts(
      { config, aiProfile: buildAiProfile('claude') },
      listing({ state: 'unsupported' })
    );
    expect(check.status).toBe('skip');
  });
});
