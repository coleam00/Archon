import { describe, test, expect } from 'bun:test';
import {
  CLAUDE_MODEL_OPTIONS,
  CODEX_MODEL_OPTIONS,
  curatedOptionsForAgent,
  effortOptionsForAgent,
  filterModelOptions,
  findPiModel,
  modelPickerShape,
  modelRefBackend,
  normalizeEffortForAgent,
  piDisconnectedBackendHint,
  piModelHint,
  piModelOptions,
  usablePiBackends,
} from './model-options';
import type {
  AgentCredentialStatus,
  AgentCredentials,
  ProviderInfo,
  ProviderModel,
} from '../skills';

/** Server-shaped row: a connection is consumed and the row usable unless the override says otherwise. */
function cred(over: Partial<AgentCredentialStatus> & { vendor: string }): AgentCredentialStatus {
  const connectionConsumed = over.connectionConsumed ?? (over.connected ?? null) !== null;
  return {
    displayName: over.vendor,
    kinds: ['api_key'],
    connected: null,
    connectionConsumed,
    subscriptionAvailable: false,
    installEnv: false,
    usable: connectionConsumed || over.installEnv === true || over.ambientConfigured === true,
    ...over,
  };
}

function piAgent(credentials: AgentCredentialStatus[]): AgentCredentials {
  return { id: 'pi', displayName: 'Pi', catalog: 'static', readiness: 'ready', credentials };
}

function model(id: string, over: Partial<ProviderModel> = {}): ProviderModel {
  return { id, label: id, ...over };
}

describe('modelPickerShape', () => {
  test('maps each known agent to its shape', () => {
    expect(modelPickerShape('pi')).toBe('pi');
    expect(modelPickerShape('claude')).toBe('curated');
    expect(modelPickerShape('codex')).toBe('curated');
  });

  test('unknown agents (and the unset row sentinel) fall back to free text', () => {
    expect(modelPickerShape('')).toBe('free');
    expect(modelPickerShape('some-future-agent')).toBe('free');
  });
});

describe('curatedOptionsForAgent', () => {
  test('claude/codex get their curated lists; others get none', () => {
    expect(curatedOptionsForAgent('claude')).toBe(CLAUDE_MODEL_OPTIONS);
    expect(curatedOptionsForAgent('codex')).toBe(CODEX_MODEL_OPTIONS);
    expect(curatedOptionsForAgent('pi')).toEqual([]);
    expect(curatedOptionsForAgent('')).toEqual([]);
  });
});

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

describe('usablePiBackends', () => {
  test('null when the matrix is unavailable or carries no pi rows', () => {
    expect(usablePiBackends(undefined)).toBeNull();
    expect(usablePiBackends([])).toBeNull();
    expect(usablePiBackends([piAgent([])])).toBeNull();
  });

  test('collects vendors with a usable credential (connected / env / ambient)', () => {
    const backends = usablePiBackends([
      piAgent([
        cred({ vendor: 'anthropic', connected: 'api_key' }),
        cred({ vendor: 'openrouter', installEnv: true }),
        cred({ vendor: 'amazon-bedrock', kinds: ['ambient'], ambientConfigured: true }),
        cred({ vendor: 'groq' }),
      ]),
    ]);
    expect(backends).not.toBeNull();
    expect([...(backends ?? [])].sort()).toEqual(['amazon-bedrock', 'anthropic', 'openrouter']);
  });

  test('pi present but nothing usable → empty set (filter to nothing, not null)', () => {
    const backends = usablePiBackends([piAgent([cred({ vendor: 'groq' })])]);
    expect(backends?.size).toBe(0);
  });
});

describe('piModelOptions', () => {
  const catalog = [
    model('anthropic/claude-haiku-4-5'),
    model('anthropic/claude-opus-4-5', { reasoningLevels: ['low', 'high'] }),
    model('groq/llama-4'),
    model('openrouter/qwen/qwen3-coder'),
  ];
  const connected = new Set(['anthropic']);

  test('default-filters to usable backends and reports the hidden count', () => {
    const r = piModelOptions(catalog, '', connected, false, 30);
    expect(r.options.map(o => o.value)).toEqual([
      'anthropic/claude-haiku-4-5',
      'anthropic/claude-opus-4-5',
    ]);
    expect(r.matchTotal).toBe(2);
    expect(r.hiddenByFilter).toBe(2);
  });

  test('showAll lifts the backend filter', () => {
    const r = piModelOptions(catalog, '', connected, true, 30);
    expect(r.options).toHaveLength(4);
    expect(r.hiddenByFilter).toBe(0);
  });

  test('null backends (matrix unavailable) means no filtering', () => {
    const r = piModelOptions(catalog, '', null, false, 30);
    expect(r.options).toHaveLength(4);
  });

  test('query matches id and label case-insensitively', () => {
    const r = piModelOptions(catalog, 'QWEN', connected, true, 30);
    expect(r.options.map(o => o.value)).toEqual(['openrouter/qwen/qwen3-coder']);
  });

  test('matches the label alone when it differs from the id', () => {
    const named = [
      model('anthropic/claude-haiku-4-5', { label: 'Claude Haiku 4.5' }),
      model('groq/llama-4', { label: 'Llama 4' }),
    ];
    // '4.5' appears only in the label — the id spells it '4-5'.
    const r = piModelOptions(named, '4.5', null, false, 30);
    expect(r.options.map(o => o.value)).toEqual(['anthropic/claude-haiku-4-5']);
  });

  test('caps options at limit but reports the full match total', () => {
    const r = piModelOptions(catalog, '', connected, true, 2);
    expect(r.options).toHaveLength(2);
    expect(r.matchTotal).toBe(4);
  });

  test('backend filter and limit cap combine without double-counting', () => {
    const wide = [
      model('anthropic/a'),
      model('anthropic/b'),
      model('anthropic/c'),
      model('groq/d'),
      model('xai/e'),
    ];
    const r = piModelOptions(wide, '', new Set(['anthropic']), false, 2);
    expect(r.options.map(o => o.value)).toEqual(['anthropic/a', 'anthropic/b']);
    expect(r.matchTotal).toBe(3); // every filtered match, not just the rendered cap
    expect(r.hiddenByFilter).toBe(2); // groq + xai, unaffected by the cap
  });

  test('undefined catalog → empty result', () => {
    const r = piModelOptions(undefined, '', null, false, 30);
    expect(r.options).toEqual([]);
    expect(r.matchTotal).toBe(0);
    expect(r.hiddenByFilter).toBe(0);
  });

  test('options carry the reasoning-level hint', () => {
    const r = piModelOptions(catalog, 'opus', connected, false, 30);
    expect(r.options[0]?.hint).toBe('reasoning: low · high');
  });
});

describe('piModelHint', () => {
  test("lists the model's reasoning levels, and nothing when it reports none", () => {
    expect(piModelHint(model('x/y', { reasoningLevels: ['minimal', 'high'] }))).toBe(
      'reasoning: minimal · high'
    );
    expect(piModelHint(model('x/z'))).toBeUndefined();
    expect(piModelHint(model('x/z', { reasoningLevels: [] }))).toBeUndefined();
  });
});

describe('findPiModel', () => {
  const catalog = [model('groq/llama-4')];

  test('exact id match, input trimmed', () => {
    expect(findPiModel(catalog, '  groq/llama-4 ')?.id).toBe('groq/llama-4');
  });

  test('no match / blank / undefined catalog → undefined', () => {
    expect(findPiModel(catalog, 'groq/llama')).toBeUndefined();
    expect(findPiModel(catalog, '')).toBeUndefined();
    expect(findPiModel(undefined, 'groq/llama-4')).toBeUndefined();
  });
});

describe('modelRefBackend', () => {
  test('extracts the backend prefix of backend/model refs', () => {
    expect(modelRefBackend('groq/llama-4')).toBe('groq');
    expect(modelRefBackend('openrouter/qwen/qwen3-coder')).toBe('openrouter');
  });

  test('no slash, leading slash, or empty → null', () => {
    expect(modelRefBackend('sonnet')).toBeNull();
    expect(modelRefBackend('/oops')).toBeNull();
    expect(modelRefBackend('')).toBeNull();
  });
});

describe('piDisconnectedBackendHint', () => {
  const agents = [
    piAgent([
      cred({ vendor: 'anthropic', connected: 'api_key' }),
      cred({ vendor: 'groq', displayName: 'Groq' }),
    ]),
  ];

  test('known backend without usable credential → non-blocking hint', () => {
    const hint = piDisconnectedBackendHint('groq/llama-4', agents);
    expect(hint).toContain('Groq');
    expect(hint).toContain('saves fine');
  });

  test('usable backend → no hint', () => {
    expect(piDisconnectedBackendHint('anthropic/claude-opus-4-5', agents)).toBeNull();
  });

  test('unknown backend (custom models.json provider) → no hint, we cannot know', () => {
    expect(piDisconnectedBackendHint('my-custom/model', agents)).toBeNull();
  });

  test('no prefix or no matrix → no hint', () => {
    expect(piDisconnectedBackendHint('sonnet', agents)).toBeNull();
    expect(piDisconnectedBackendHint('groq/llama-4', undefined)).toBeNull();
  });
});

describe('filterModelOptions', () => {
  const options = [{ value: 'sonnet' }, { value: 'opus' }, { value: 'haiku' }];

  test('case-insensitive substring over values; blank returns all', () => {
    expect(filterModelOptions(options, 'OP').map(o => o.value)).toEqual(['opus']);
    expect(filterModelOptions(options, '  ')).toHaveLength(3);
    expect(filterModelOptions(options, 'gpt')).toEqual([]);
  });
});
