import { describe, test, expect } from 'bun:test';
import {
  catalogOptions,
  effortOffered,
  effortOptionsForAgent,
  effortOptionsForModel,
  normalizeEffortForAgent,
} from './model-options';
import type { ProviderInfo, ProviderModel, ProviderModelCatalog } from '../skills';

function model(id: string, over: Partial<ProviderModel> = {}): ProviderModel {
  return { id, label: id, ...over };
}

const LADDER: NonNullable<ProviderInfo['effortLevels']> = ['minimal', 'high', 'persistent'];

/** `GET /api/providers` shape, trimmed to what the effort helpers read. */
const PROVIDERS = [
  { id: 'claude', effortLevels: LADDER },
  { id: 'codex', effortLevels: LADDER },
  { id: 'pi', effortLevels: LADDER },
  { id: 'no-effort' },
];

describe('effortOptionsForAgent', () => {
  // #2556: one ladder, and the capability — not a hardcoded id list — decides
  // who shows the field. Pi and Copilot were previously hidden despite having
  // the control, so a tier's effort silently vanished on them.
  test('returns the ladder supplied by the provider API', () => {
    for (const id of ['claude', 'codex', 'pi']) {
      expect(effortOptionsForAgent(id, PROVIDERS)).toEqual(LADDER);
    }
  });

  test('agents with no reasoning control get null (field hidden)', () => {
    expect(effortOptionsForAgent('no-effort', PROVIDERS)).toBeNull();
    expect(effortOptionsForAgent('', PROVIDERS)).toBeNull();
    expect(effortOptionsForAgent('claude', [])).toBeNull();
  });
});

describe('normalizeEffortForAgent', () => {
  test('carries any rung across a switch between effort-capable agents', () => {
    expect(normalizeEffortForAgent('claude', 'high', PROVIDERS)).toBe('high');
    expect(normalizeEffortForAgent('claude', 'minimal', PROVIDERS)).toBe('minimal');
    expect(normalizeEffortForAgent('codex', 'persistent', PROVIDERS)).toBe('persistent');
  });

  test('clears a value that is not a rung', () => {
    expect(normalizeEffortForAgent('claude', 'extreme', PROVIDERS)).toBe('');
  });

  test('clears any value for agents without an effort concept', () => {
    expect(normalizeEffortForAgent('no-effort', 'high', PROVIDERS)).toBe('');
    expect(normalizeEffortForAgent('', 'high', PROVIDERS)).toBe('');
  });
});

describe('effortOptionsForModel', () => {
  const catalog: ProviderModelCatalog = {
    state: 'models',
    models: [
      model('narrow', { reasoningLevels: ['minimal', 'persistent'] }),
      model('native', { reasoningLevels: ['off', 'high'] }),
      model('none', { reasoningLevels: [] }),
      model('unreported'),
    ],
  };

  test('narrows the ladder to the levels the model reports, matching the trimmed id', () => {
    expect(effortOptionsForModel(LADDER, catalog, ' narrow ')).toEqual(['minimal', 'persistent']);
  });

  test('never offers a reported level off the ladder', () => {
    expect(effortOptionsForModel(LADDER, catalog, 'native')).toEqual(['high']);
  });

  test('a model reporting no levels is offered none', () => {
    expect(effortOptionsForModel(LADDER, catalog, 'none')).toEqual([]);
  });

  test('keeps the ladder when the model reports nothing, is not listed, or nothing is listed', () => {
    expect(effortOptionsForModel(LADDER, catalog, 'unreported')).toEqual(LADDER);
    expect(effortOptionsForModel(LADDER, catalog, 'typed-by-hand')).toEqual(LADDER);
    expect(effortOptionsForModel(LADDER, undefined, 'narrow')).toEqual(LADDER);
    expect(effortOptionsForModel(LADDER, { state: 'failed', reason: 'x' }, 'narrow')).toEqual(
      LADDER
    );
  });

  test('null when the provider has no effort control', () => {
    expect(effortOptionsForModel(null, catalog, 'narrow')).toBeNull();
  });
});

describe('effortOffered', () => {
  test('blank is always savable, and anything is when there is no control to check', () => {
    expect(effortOffered('', [])).toBe(true);
    expect(effortOffered('high', null)).toBe(true);
  });

  test('a level must be one of the offered levels', () => {
    expect(effortOffered('high', ['minimal', 'high'])).toBe(true);
    expect(effortOffered('persistent', ['minimal', 'high'])).toBe(false);
  });
});

describe('catalogOptions', () => {
  const models = [
    model('openai/gpt-5', { label: 'GPT-5', reasoningLevels: ['low', 'high'] }),
    model('groq/llama-4', { label: 'Llama 4' }),
    model('groq/qwen-3', { label: 'Qwen 3' }),
  ];

  test('matches the label case-insensitively', () => {
    expect(catalogOptions(models, 'LLAMA 4', 10).options).toEqual([{ value: 'groq/llama-4' }]);
  });

  test('matches the id case-insensitively, with a reasoning hint', () => {
    expect(catalogOptions(models, 'OPENAI/', 10).options).toEqual([
      { value: 'openai/gpt-5', hint: 'reasoning: low · high' },
    ]);
  });

  test('caps the options and counts every match', () => {
    const r = catalogOptions(models, 'groq', 1);
    expect(r.options).toHaveLength(1);
    expect(r.matchTotal).toBe(2);
  });

  test('a picked id or a blank query lists everything', () => {
    expect(catalogOptions(models, 'groq/llama-4', 10).matchTotal).toBe(3);
    expect(catalogOptions(models, '  ', 10).matchTotal).toBe(3);
  });

  test('no match is an empty list', () => {
    expect(catalogOptions(models, 'nothing', 10)).toEqual({ options: [], matchTotal: 0 });
  });
});
