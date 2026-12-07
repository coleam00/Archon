import { describe, expect, test } from 'bun:test';
import {
  catalogModelOptions,
  effortOptionsForAgent,
  modelDetailsHint,
  normalizeEffortForAgent,
  piDisconnectedBackendHint,
  usablePiBackends,
  type CatalogModel,
} from './model-options';
import type { AgentCredentialStatus, AgentCredentials, ProviderInfo } from '../skills';

function backend(vendor: string, usable: boolean): AgentCredentialStatus {
  return {
    vendor,
    displayName: vendor,
    kinds: ['api_key'],
    connected: null,
    connectionConsumed: false,
    subscriptionAvailable: false,
    installEnv: usable,
    usable,
  };
}

function model(id: string, label: string, provider: string): CatalogModel {
  return {
    id,
    label,
    details: {
      provider,
      modelId: id,
      reasoning: true,
      cost: { input: 1, output: 2 },
      contextWindow: 200_000,
    },
  };
}

const models = [
  model('anthropic/claude-haiku-4-5', 'Claude Haiku 4.5', 'anthropic'),
  model('anthropic/claude-sonnet-4-6', 'Claude Sonnet 4.6', 'anthropic'),
  model('groq/llama-4', 'Llama 4', 'groq'),
];

const agents: AgentCredentials[] = [
  {
    id: 'pi',
    displayName: 'Pi',
    catalog: 'static',
    ready: true,
    credentials: [backend('anthropic', true), backend('groq', false)],
  },
];

describe('catalog model options', () => {
  test('matches canonical IDs and display names case-insensitively', () => {
    expect(catalogModelOptions('pi', models, 'GROQ/LLAMA', 30).options).toEqual([models[2]]);
    expect(catalogModelOptions('pi', models, '4.5', 30).options).toEqual([models[0]]);
  });

  test('matches Pi ID spellings while preserving literal label searches and non-Pi IDs', () => {
    const items = [model('local/plain', 'Plain / Model', 'local')];
    expect(catalogModelOptions('pi', items, 'local / pl', 30).options).toEqual(items);
    expect(catalogModelOptions('pi', items, 'plain / model', 30).options).toEqual(items);
    expect(catalogModelOptions('other', items, 'local / pl', 30).options).toEqual([]);
  });

  test('a query can also match a literal slash inside the Pi model name', () => {
    const items = [model('openrouter/Qwen / Model', 'Other label', 'openrouter')];
    expect(catalogModelOptions('pi', items, 'Qwen / Model', 30).options).toEqual(items);
    expect(catalogModelOptions('pi', items, 'openrouter / Qwen / Model', 30).options).toEqual(
      items
    );
  });

  test('caps visible results and distinguishes models hidden by the backend filter', () => {
    expect(catalogModelOptions('pi', models, '', 1, usablePiBackends(agents))).toEqual({
      options: [models[0]],
      more: 1,
      hiddenByFilter: 1,
    });
    expect(catalogModelOptions('pi', models, '', 30).options).toEqual(models);
  });

  test('keeps backend readiness separate from model metadata', () => {
    expect(usablePiBackends(undefined)).toBeNull();
    expect(piDisconnectedBackendHint('groq/llama-4', agents)).toContain('Connect groq');
    expect(piDisconnectedBackendHint('anthropic/claude-haiku-4-5', agents)).toBeNull();
    expect(piDisconnectedBackendHint('local/custom', agents)).toBeNull();
  });

  test('formats reasoning, cost and context metadata', () => {
    const { details } = model('test/model', 'Test', 'test');
    if (details === undefined) throw new Error('Expected model details');
    expect(modelDetailsHint(details)).toBe('$1/M in · $2/M out · reasoning · 200k ctx');
  });
});

const ladder: NonNullable<ProviderInfo['effortLevels']> = ['minimal', 'high', 'persistent'];
const providers = [{ id: 'codex', effortLevels: ladder }, { id: 'custom-provider' }];

describe('effort options', () => {
  test('uses the provider ladder when model effort metadata is absent', () => {
    expect(effortOptionsForAgent('codex', providers)).toEqual(ladder);
    expect(effortOptionsForAgent('custom-provider', providers)).toBeNull();
  });

  test('uses the intersection when the model reports supported levels', () => {
    expect(effortOptionsForAgent('codex', providers, ['low', 'high'])).toEqual(['high']);
    expect(effortOptionsForAgent('codex', providers, [])).toEqual([]);
  });

  test('carries saved effort across a provider change if the new provider accepts it', () => {
    expect(normalizeEffortForAgent('codex', 'high', providers)).toBe('high');
    expect(normalizeEffortForAgent('codex', 'extreme', providers)).toBe('');
    expect(normalizeEffortForAgent('custom-provider', 'high', providers)).toBe('');
  });
});
