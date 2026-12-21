// @archon-test-isolated
import { beforeAll, expect, test } from 'bun:test';
import { getRegisteredProviders, providerRegistry } from '@archon/providers';
import { readRecordedRunDefaults } from '@archon/providers/recorded-config';
import { registerBuiltinProviders, registerCommunityProviders } from '@archon/providers/in-process';
import { buildAiProfile } from './model-validation';
import {
  createRunAiConfigurationSnapshot,
  readRunAiConfigurationSnapshot,
  restoreRunAiConfigurationDefaults,
} from './run-ai-configuration';
import type { WorkflowConfig } from './deps';

const host = { providers: providerRegistry, readRecordedProviderDefaults: readRecordedRunDefaults };

beforeAll(() => {
  registerBuiltinProviders();
  registerCommunityProviders();
});

function config(): WorkflowConfig {
  return {
    assistant: 'claude',
    commands: {},
    assistants: {
      claude: { model: 'sonnet', settingSources: ['user'] },
      codex: {},
      pi: {
        model: 'openai/gpt',
        env: { API_KEY: 'secret' },
        maxConcurrent: 3,
        enableExtensions: false,
      },
    },
    envVars: { API_KEY: 'secret' },
    protectedCredentialValues: ['secret'],
  };
}

test('snapshot is an owned credential-free JSON record accepted by every provider run parser', () => {
  const current = config();
  const profile = buildAiProfile('claude', {
    repoAliases: { '@custom': { provider: 'claude', model: 'opus' } },
  });
  // The writer records only declared fields, whatever its caller holds.
  const large = { provider: 'claude', model: 'opus', undeclared: 'value' };
  const snapshot = createRunAiConfigurationSnapshot(providerRegistry, current, profile, {
    tiers: { large },
  });
  expect(snapshot.modelOverrides).toEqual({
    tiers: { large: { provider: 'claude', model: 'opus' } },
  });
  const restored = readRunAiConfigurationSnapshot(
    host,
    JSON.parse(JSON.stringify({ ai_configuration: snapshot }))
  );
  expect(restored).toEqual(snapshot);
  expect(JSON.stringify(snapshot)).not.toContain('secret');
  expect(snapshot.assistants.pi).toEqual({ model: 'openai/gpt', enableExtensions: false });
  expect(snapshot.assistants.codex).toEqual({});
  for (const provider of getRegisteredProviders()) {
    expect(provider.parseConfig(snapshot.assistants[provider.id]!, 'run')).toEqual(
      snapshot.assistants[provider.id]
    );
  }
  current.assistants.claude.model = 'changed';
  profile.aliases['@custom']!.model = 'changed';
  expect(snapshot.assistants.claude).toEqual({ model: 'sonnet' });
  expect(snapshot.baseAiProfile.aliases['@custom']?.model).toBe('opus');
});

test('absence is legacy; malformed and unsupported snapshots fail without disclosing payloads', () => {
  expect(readRunAiConfigurationSnapshot(host, {})).toBeUndefined();
  const snapshot = createRunAiConfigurationSnapshot(
    providerRegistry,
    config(),
    buildAiProfile('claude'),
    {}
  );
  // A complete record of another version, so only the version refuses it.
  for (const value of [undefined, null, { ...snapshot, version: 2, credential: 'secret' }]) {
    expect(() => readRunAiConfigurationSnapshot(host, { ai_configuration: value })).toThrow(
      'Invalid recorded run AI configuration.'
    );
  }
  // Settings Pi declares but refuses for a run stay refused; a key Pi does not declare is dropped.
  for (const defaults of [{ env: { API_KEY: 'secret' } }, { maxConcurrent: 3 }]) {
    expect(() =>
      readRunAiConfigurationSnapshot(host, {
        ai_configuration: { ...snapshot, assistants: { ...snapshot.assistants, pi: defaults } },
      })
    ).toThrow('invalid provider defaults');
  }
  const newer = {
    ai_configuration: {
      ...snapshot,
      assistants: { ...snapshot.assistants, pi: { model: 'openai/gpt', apiKey: 'secret' } },
    },
  };
  expect(readRunAiConfigurationSnapshot(host, newer)?.assistants.pi).toEqual({
    model: 'openai/gpt',
  });
  // Without the host's reader, provider defaults must pass `run` whole.
  expect(() => readRunAiConfigurationSnapshot({ providers: providerRegistry }, newer)).toThrow(
    'invalid provider defaults'
  );
});

test('saved AI omissions remain omissions while native and process settings refresh', () => {
  const snapshot = createRunAiConfigurationSnapshot(
    providerRegistry,
    { ...config(), assistants: { claude: {}, codex: {}, pi: {} } },
    buildAiProfile('claude'),
    {}
  );
  const current = config();
  restoreRunAiConfigurationDefaults(providerRegistry, current, snapshot);
  expect(current.assistants.claude).toEqual({ settingSources: ['user'] });
  expect(current.assistants.pi).toEqual({ env: { API_KEY: 'secret' }, maxConcurrent: 3 });
});

test('a snapshot tolerates removed provider entries while retaining defaults for registered providers', () => {
  const snapshot = createRunAiConfigurationSnapshot(
    providerRegistry,
    config(),
    buildAiProfile('claude'),
    {}
  );
  const recorded = {
    ...snapshot,
    assistants: {
      ...snapshot.assistants,
      opencode: {},
      copilot: {},
    },
  };

  const read = readRunAiConfigurationSnapshot(host, {
    ai_configuration: JSON.parse(JSON.stringify(recorded)),
  });
  expect(read?.assistants).toEqual(snapshot.assistants);
  expect(read?.assistants).not.toHaveProperty('opencode');
  expect(read?.assistants).not.toHaveProperty('copilot');

  const current = config();
  restoreRunAiConfigurationDefaults(providerRegistry, current, read!);
  expect(current.assistants.claude).toEqual({ model: 'sonnet', settingSources: ['user'] });
  expect(current.assistants.pi).toMatchObject({
    model: 'openai/gpt',
    enableExtensions: false,
    env: { API_KEY: 'secret' },
    maxConcurrent: 3,
  });
  expect(current.assistants).not.toHaveProperty('opencode');
  expect(current.assistants).not.toHaveProperty('copilot');

  expect(() =>
    readRunAiConfigurationSnapshot(host, {
      ai_configuration: {
        ...recorded,
        modelOverrides: {
          tiers: { large: { provider: 'opencode', model: 'gpt' } },
        },
      },
    })
  ).toThrow('unavailable or invalid provider defaults');
});

test('restoring an unread snapshot rejects removed providers', () => {
  const snapshot = createRunAiConfigurationSnapshot(
    providerRegistry,
    config(),
    buildAiProfile('claude'),
    {}
  );
  expect(() =>
    restoreRunAiConfigurationDefaults(providerRegistry, config(), {
      ...snapshot,
      assistants: { ...snapshot.assistants, opencode: {} },
    })
  ).toThrow("Provider 'opencode' was removed");
});

test('a snapshot without a configured default provider is plain JSON', () => {
  const current = config();
  current.assistant = undefined;
  const snapshot = createRunAiConfigurationSnapshot(
    providerRegistry,
    current,
    buildAiProfile(undefined, {}),
    {}
  );
  expect(JSON.parse(JSON.stringify(snapshot))).toStrictEqual(snapshot);
});
