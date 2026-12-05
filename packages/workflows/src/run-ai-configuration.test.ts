// @archon-test-isolated
import { beforeAll, expect, test } from 'bun:test';
import { getRegisteredProviders, providerRegistry } from '@archon/providers';
import { registerBuiltinProviders, registerCommunityProviders } from '@archon/providers/in-process';
import { buildAiProfile } from './model-validation';
import {
  createRunAiConfigurationSnapshot,
  readRunAiConfigurationSnapshot,
  restoreRunAiConfigurationDefaults,
} from './run-ai-configuration';
import type { WorkflowConfig } from './deps';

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
  const snapshot = createRunAiConfigurationSnapshot(providerRegistry, current, profile, {});
  const restored = readRunAiConfigurationSnapshot(
    providerRegistry,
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
  expect(readRunAiConfigurationSnapshot(providerRegistry, {})).toBeUndefined();
  for (const value of [undefined, null, { version: 2, credential: 'secret' }]) {
    expect(() =>
      readRunAiConfigurationSnapshot(providerRegistry, { ai_configuration: value })
    ).toThrow('Invalid recorded run AI configuration.');
  }
  const snapshot = createRunAiConfigurationSnapshot(
    providerRegistry,
    config(),
    buildAiProfile('claude'),
    {}
  );
  for (const defaults of [
    { env: { API_KEY: 'secret' } },
    { maxConcurrent: 3 },
    { apiKey: 'secret' },
  ]) {
    expect(() =>
      readRunAiConfigurationSnapshot(providerRegistry, {
        ai_configuration: { ...snapshot, assistants: { ...snapshot.assistants, pi: defaults } },
      })
    ).toThrow('invalid provider defaults');
  }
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

test('a gateway route is frozen across continuation while secrets and binary paths remain live', () => {
  const current = config();
  const claude = {
    baseUrl: 'https://launch.example.com',
    credential: 'anthropic-gateway',
    headers: { 'X-Team': 'launch' },
  };
  const codex = {
    baseUrl: 'https://launch.example.com/v1',
    credential: 'openai-gateway',
    headers: { 'X-Team': 'launch' },
  };
  current.assistants.claude = { ...claude, claudeBinaryPath: '/launch/claude' };
  current.assistants.codex = { ...codex, codexBinaryPath: '/launch/codex' };
  current.envVars = {
    ARCHON_ANTHROPIC_GATEWAY_API_KEY: 'launch-secret',
    ARCHON_OPENAI_GATEWAY_API_KEY: 'launch-secret',
  };
  const snapshot = createRunAiConfigurationSnapshot(
    providerRegistry,
    current,
    buildAiProfile('claude'),
    {}
  );
  expect(snapshot.assistants.claude).toEqual(claude);
  expect(snapshot.assistants.codex).toEqual(codex);
  expect(JSON.stringify(snapshot)).not.toContain('launch-secret');
  current.assistants.claude = {
    baseUrl: 'https://live.example.com',
    credential: 'anthropic-gateway',
    claudeBinaryPath: '/live/claude',
  };
  current.assistants.codex = { codexBinaryPath: '/live/codex' };
  current.envVars = { ARCHON_OPENAI_GATEWAY_API_KEY: 'live-secret' };
  restoreRunAiConfigurationDefaults(providerRegistry, current, snapshot);
  expect(current.assistants.claude).toEqual({ ...claude, claudeBinaryPath: '/live/claude' });
  expect(current.assistants.codex).toEqual({ ...codex, codexBinaryPath: '/live/codex' });
  expect(current.envVars).toEqual({ ARCHON_OPENAI_GATEWAY_API_KEY: 'live-secret' });
});

test('adding a gateway after launch does not reroute a recorded native run', () => {
  const current = config();
  const snapshot = createRunAiConfigurationSnapshot(
    providerRegistry,
    current,
    buildAiProfile('claude'),
    {}
  );
  current.assistants.codex = {
    baseUrl: 'https://later.example.com/v1',
    credential: 'openai-gateway',
  };
  restoreRunAiConfigurationDefaults(providerRegistry, current, snapshot);
  expect(current.assistants.codex).toEqual({});
});
