import { expect, test } from 'bun:test';
import { parseClaudeConfig, parseClaudeConfigStrict } from '../claude/config';
import { parseCodexConfig, parseCodexConfigStrict } from '../codex/config';
import { gatewayCredentialStatus, requireGatewayApiKey } from './gateway';

for (const [credential, strict, runtime] of [
  ['anthropic-gateway', parseClaudeConfigStrict, parseClaudeConfig],
  ['openai-gateway', parseCodexConfigStrict, parseCodexConfig],
] as const) {
  const route = {
    baseUrl: 'https://gateway.example.com/v1',
    headers: { 'X-Team': 'platform' },
    credential,
  };
  test(`${credential}: route survives install, run, snapshot, and runtime parsing`, () => {
    for (const scope of ['install', 'run', 'snapshot'] as const) {
      expect(strict(route, scope)).toEqual(route);
      expect(strict({}, scope)).toEqual({});
    }
    expect(runtime(route)).toEqual(route);
    expect(strict({ ...route, model: 'model' }, 'snapshot')).toEqual({ ...route, model: 'model' });
  });
  const badRoutes = [
    { ...route, credential: 'unknown-gateway' },
    { ...route, credential: undefined },
    { baseUrl: route.baseUrl },
    { credential },
    { headers: {} },
    ...[
      'file:///tmp/model',
      'ftp://gateway.example.com',
      'not-a-url',
      'https://gateway.example.com:wrong',
      'https://user:secret@gateway.example.com/v1',
      'https://gateway.example.com/v1?api_key=secret',
      'https://gateway.example.com/#secret',
      'https://gateway.example.com/\n',
      'https://gateway.example.com\\user@evil.test',
      'http://gateway.example.com/v1',
      'http://10.0.0.5:8085/v1',
    ].map(baseUrl => ({ ...route, baseUrl })),
    ...[
      'Authorization',
      'authorization',
      'PROXY-AUTHORIZATION',
      'X-Api-Key',
      'api-key',
      'Cookie',
      'ChatGPT-Account-Id',
      'X-Auth-Token',
      'X-Secret',
      'X Team',
      'X-Team\r\nAuthorization',
    ].map(name => ({ ...route, headers: { [name]: 'secret' } })),
    ...['platform\r\nAuthorization: secret', 'platform\nX-Other: evil', '\0', 'unicode\u2028'].map(
      value => ({ ...route, headers: { 'X-Team': value } })
    ),
    { ...route, apiKey: 'secret' },
    { ...route, wireApi: 'chat' },
  ];
  test(`${credential}: invalid routes are refused in every authored scope`, () => {
    for (const scope of ['install', 'run', 'snapshot'] as const) {
      for (const config of badRoutes) expect(() => strict(config, scope)).toThrow();
    }
  });
  test(`${credential}: loopback HTTP is the only cleartext route`, () => {
    for (const baseUrl of [
      'http://127.0.0.1:8085/v1',
      'http://localhost:8085/v1',
      'http://[::1]:8085/v1',
    ]) {
      for (const scope of ['install', 'run', 'snapshot'] as const) {
        expect(strict({ ...route, baseUrl }, scope)).toEqual({ ...route, baseUrl });
      }
      expect(runtime({ ...route, baseUrl })).toEqual({ ...route, baseUrl });
    }
  });
  test(`${credential}: runtime must not prune an invalid route into native auth`, () => {
    for (const config of badRoutes.filter(
      config => !('apiKey' in config) && !('wireApi' in config)
    ))
      expect(() => runtime(config)).toThrow();
  });
}

test('gateway credential validation refuses missing, blank, CRLF, and non-ASCII keys without exposing them', () => {
  for (const credential of ['anthropic-gateway', 'openai-gateway'] as const) {
    const name =
      credential === 'anthropic-gateway'
        ? 'ARCHON_ANTHROPIC_GATEWAY_API_KEY'
        : 'ARCHON_OPENAI_GATEWAY_API_KEY';
    for (const secret of ['', ' ', 'bad\r\nkey', 'bad\0key', '中文']) {
      const env = { [name]: secret, ANTHROPIC_API_KEY: 'native', CODEX_API_KEY: 'native' };
      expect(gatewayCredentialStatus(credential, env).state).not.toBe('usable');
      expect(() => requireGatewayApiKey(credential, env)).toThrow();
    }
    const env = { [name]: 'gateway-key' };
    expect(gatewayCredentialStatus(credential, env)).toEqual({ state: 'usable', source: 'native' });
    expect(requireGatewayApiKey(credential, env)).toBe('gateway-key');
  }
});
