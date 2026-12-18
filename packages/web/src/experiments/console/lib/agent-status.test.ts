import { describe, test, expect } from 'bun:test';
import {
  agentReadiness,
  filterCredentials,
  modelCountByBackend,
  modelRefBackend,
  providerOptionHint,
  splitPiCredentials,
  unconsumedConnectionNote,
  vendorCredentials,
} from './agent-status';
import type { AgentCredentialStatus, AgentCredentials, ProviderModel } from '../skills';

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

type StaticAgent = Extract<AgentCredentials, { catalog: 'static' }>;

function agent(over: Partial<StaticAgent> & { id: string }): StaticAgent {
  return {
    displayName: over.id,
    catalog: 'static',
    readiness: 'not_checked',
    credentials: [],
    ...over,
  };
}

function dynamicAgent(id: string, credentials: AgentCredentialStatus[] = []): AgentCredentials {
  return { id, displayName: id, catalog: 'dynamic', credentials };
}

describe('agentReadiness', () => {
  test('dynamic catalog → dynamic state regardless of credentials', () => {
    // Realistic fixture: even if a future server populated credentials on a
    // dynamic agent, the catalog kind must win.
    const r = agentReadiness(
      dynamicAgent('dynamic-agent', [cred({ vendor: 'some-backend', connected: 'api_key' })])
    );
    expect(r.state).toBe('dynamic');
  });

  test('server readiness not_checked → not-checked, not a missing credential', () => {
    const r = agentReadiness(agent({ id: 'codex', credentials: [cred({ vendor: 'openai' })] }));
    expect(r).toEqual({ state: 'not-checked', detail: 'not checked' });
  });

  test('single-credential agent names the credential kind', () => {
    expect(
      agentReadiness(
        agent({
          id: 'claude',
          readiness: 'ready',
          credentials: [
            cred({ vendor: 'anthropic', displayName: 'Anthropic', connected: 'api_key' }),
          ],
        })
      ).detail
    ).toBe('Anthropic key connected');
    expect(
      agentReadiness(
        agent({
          id: 'subscription-agent',
          readiness: 'ready',
          credentials: [
            cred({
              vendor: 'github-copilot',
              kinds: ['api_key', 'subscription'],
              connected: 'oauth',
            }),
          ],
        })
      ).detail
    ).toBe('subscription connected');
    expect(
      agentReadiness(
        agent({
          id: 'claude',
          readiness: 'ready',
          credentials: [cred({ vendor: 'anthropic', installEnv: true })],
        })
      ).detail
    ).toBe('using install env');
  });

  test('a stored connection the agent does not consume is never named as its reason', () => {
    const claudeSubscriptionOnPi = cred({
      vendor: 'anthropic',
      connected: 'oauth',
      connectionConsumed: false,
      installEnv: true,
    });
    expect(
      agentReadiness(agent({ id: 'pi', readiness: 'ready', credentials: [claudeSubscriptionOnPi] }))
        .detail
    ).toBe('using install env');
  });

  test('single-credential agent ready via ambient detection names the chain', () => {
    expect(
      agentReadiness(
        agent({
          id: 'pi-bedrock-only',
          readiness: 'ready',
          credentials: [
            cred({ vendor: 'amazon-bedrock', kinds: ['ambient'], ambientConfigured: true }),
          ],
        })
      ).detail
    ).toBe('ambient credentials detected');
  });

  test('multi-credential agent counts usable backends (connected + env + ambient)', () => {
    const pi = agent({
      id: 'pi',
      readiness: 'ready',
      credentials: [
        cred({ vendor: 'anthropic', connected: 'api_key' }),
        cred({ vendor: 'openrouter', installEnv: true }),
        cred({ vendor: 'groq' }),
        cred({ vendor: 'amazon-bedrock', kinds: ['ambient'], ambientConfigured: true }),
      ],
    });
    expect(agentReadiness(pi)).toEqual({ state: 'ready', detail: '3 backends connected' });
  });

  test('multi-credential agent with one usable backend uses singular', () => {
    const pi = agent({
      id: 'pi',
      readiness: 'ready',
      credentials: [cred({ vendor: 'anthropic', connected: 'api_key' }), cred({ vendor: 'groq' })],
    });
    expect(agentReadiness(pi).detail).toBe('1 backend connected');
  });
});

describe('providerOptionHint', () => {
  const agents = [
    agent({
      id: 'pi',
      readiness: 'ready',
      credentials: [
        cred({ vendor: 'anthropic', connected: 'api_key' }),
        cred({ vendor: 'openrouter', connected: 'api_key' }),
        cred({ vendor: 'groq' }),
      ],
    }),
    agent({ id: 'codex', credentials: [cred({ vendor: 'openai' })] }),
    agent({
      id: 'claude',
      readiness: 'ready',
      credentials: [cred({ vendor: 'anthropic', connected: 'api_key' })],
    }),
    dynamicAgent('dynamic-agent'),
  ];

  test('multi-backend ready agent gets a backend count suffix', () => {
    expect(providerOptionHint(agents, 'pi')).toBe(' — 2 backends connected');
  });

  test('agent without any visible credential reads "not checked"', () => {
    expect(providerOptionHint(agents, 'codex')).toBe(' — not checked');
  });

  test('single-credential ready agent gets no suffix (no extra signal needed)', () => {
    expect(providerOptionHint(agents, 'claude')).toBe('');
  });

  test('dynamic agents and unknown ids get no suffix', () => {
    expect(providerOptionHint(agents, 'dynamic-agent')).toBe('');
    expect(providerOptionHint(agents, 'nope')).toBe('');
  });

  test('undefined agents data (401 or error) → no suffix', () => {
    expect(providerOptionHint(undefined, 'pi')).toBe('');
  });
});

describe('splitPiCredentials', () => {
  test('ambient rows are status-only even when also key-connectable', () => {
    const pi = agent({
      id: 'pi',
      credentials: [
        cred({ vendor: 'anthropic', connected: 'api_key' }),
        cred({ vendor: 'openrouter', installEnv: true }),
        cred({ vendor: 'groq' }),
        cred({ vendor: 'google-vertex', kinds: ['api_key', 'ambient'] }),
        cred({ vendor: 'amazon-bedrock', kinds: ['ambient'] }),
      ],
    });
    const groups = splitPiCredentials(pi, new Set());
    expect(groups.active.map(c => c.vendor)).toEqual(['anthropic', 'openrouter']);
    expect(groups.addable.map(c => c.vendor)).toEqual(['groq']);
    expect(groups.ambient.map(c => c.vendor)).toEqual(['google-vertex', 'amazon-bedrock']);
  });

  test('subscription-only credential lands in no group until connected (intentional)', () => {
    // A backend with no api_key kind can't be key-connected via the picker;
    // it only surfaces once a subscription connect makes it active.
    const sub = cred({ vendor: 'sub-only', kinds: ['subscription'] });
    const before = splitPiCredentials(agent({ id: 'pi', credentials: [sub] }), new Set());
    expect(before.active).toEqual([]);
    expect(before.addable).toEqual([]);
    expect(before.ambient).toEqual([]);

    const after = splitPiCredentials(
      agent({ id: 'pi', credentials: [{ ...sub, connected: 'oauth' }] }),
      new Set()
    );
    expect(after.active.map(c => c.vendor)).toEqual(['sub-only']);
  });

  test('a backend with stored credentials and no default is active, so its refusal shows', () => {
    const groups = splitPiCredentials(
      agent({ id: 'pi', credentials: [cred({ vendor: 'groq' }), cred({ vendor: 'xai' })] }),
      new Set(['groq'])
    );
    expect(groups.active.map(c => c.vendor)).toEqual(['groq']);
    expect(groups.addable.map(c => c.vendor)).toEqual(['xai']);
  });
});

describe('filterCredentials', () => {
  const creds = [
    cred({ vendor: 'opencode', displayName: 'OpenCode Zen' }),
    cred({ vendor: 'openrouter', displayName: 'OpenRouter' }),
    cred({ vendor: 'groq', displayName: 'Groq' }),
  ];

  test('matches display name and vendor id case-insensitively', () => {
    expect(filterCredentials(creds, 'ZEN').map(c => c.vendor)).toEqual(['opencode']);
    expect(filterCredentials(creds, 'open').map(c => c.vendor)).toEqual(['opencode', 'openrouter']);
  });

  test('blank query returns everything', () => {
    expect(filterCredentials(creds, '  ')).toHaveLength(3);
  });
});

describe('modelCountByBackend', () => {
  test('counts Pi models per backend id prefix; undefined listing → empty map', () => {
    const model = (provider: string, id: string): ProviderModel => ({
      id: `${provider}/${id}`,
      label: id,
    });
    const counts = modelCountByBackend([model('groq', 'a'), model('groq', 'b'), model('xai', 'c')]);
    expect(counts.get('groq')).toBe(2);
    expect(counts.get('xai')).toBe(1);
    expect(modelCountByBackend(undefined).size).toBe(0);
  });
});

describe('vendorCredentials', () => {
  const stored = (vendor: string, name: string) => ({ vendor, name, kind: 'api_key' as const });
  const byDefault = (vendor: string, name: string, projectKey: string | null, missing = false) => ({
    vendor,
    projectKey,
    name,
    setBy: 'operator',
    setAt: '2026-12-01T00:00:00Z',
    projectName: projectKey,
    missing,
  });

  test('splits the install default from project defaults; runs do not refuse', () => {
    const v = vendorCredentials(
      {
        credentials: [
          stored('anthropic', 'work'),
          stored('anthropic', 'home'),
          stored('openai', 'x'),
        ],
        defaults: [byDefault('anthropic', 'work', null), byDefault('anthropic', 'home', 'p1')],
      },
      'anthropic'
    );
    expect(v.credentials.map(c => c.name)).toEqual(['work', 'home']);
    expect(v.installDefault?.name).toBe('work');
    expect(v.projectDefaults.map(d => d.projectKey)).toEqual(['p1']);
    expect(v.refusal).toBeNull();
  });

  test('stored credentials with no install default refuse; a vendor with none does not', () => {
    const list = { credentials: [stored('anthropic', 'work')], defaults: [] };
    expect(vendorCredentials(list, 'anthropic').refusal).toBe(
      'no install default: runs without a project default refuse'
    );
    expect(vendorCredentials(list, 'openai').refusal).toBeNull();
  });

  test('an install default naming a removed credential refuses', () => {
    const v = vendorCredentials(
      { credentials: [], defaults: [byDefault('anthropic', 'gone', null, true)] },
      'anthropic'
    );
    expect(v.refusal).toBe("install default 'gone' was removed: runs refuse until it is set again");
  });
});

describe('unconsumedConnectionNote', () => {
  test('a stored connection the agent does not consume points at the env channel', () => {
    const note = unconsumedConnectionNote(
      cred({
        vendor: 'anthropic',
        displayName: 'Anthropic',
        kinds: ['api_key'],
        connected: 'oauth',
        connectionConsumed: false,
      })
    );
    expect(note).toBe(
      'install default is a subscription this agent cannot use · to use Anthropic here, set its API key in the install or codebase env'
    );
  });

  test('a consumed or absent connection has no note', () => {
    expect(unconsumedConnectionNote(cred({ vendor: 'anthropic', connected: 'oauth' }))).toBeNull();
    expect(unconsumedConnectionNote(cred({ vendor: 'anthropic' }))).toBeNull();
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
