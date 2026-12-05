// @archon-test-isolated
import { expect, test } from 'bun:test';
import { descriptor as claude } from '@archon/providers/claude/descriptor';
import { descriptor as codex } from '@archon/providers/codex/descriptor';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { getRegistration } from '@archon/providers';
import { processProviderRegistration } from './process-registration';

registerBuiltinProviders();

for (const [descriptor, credential, native] of [
  [claude, 'anthropic-gateway', 'anthropic'],
  [codex, 'openai-gateway', 'openai'],
] as const) {
  const process = processProviderRegistration(descriptor, ['provider']);
  const inProcess = getRegistration(descriptor.id);
  const route = {
    baseUrl: 'http://127.0.0.1:8085/v1',
    credential,
    headers: { 'X-Team': 'platform' },
  };
  test(`${descriptor.id}: process and in-process config, snapshot, and credential authority agree`, () => {
    for (const registration of [process, inProcess]) {
      expect(registration.credentials.vendorFor(undefined)).toBe(native);
      expect(registration.credentials.vendorFor('other/model', route)).toBe(credential);
      expect(registration.credentials.vendorFor(undefined, route)).toBe(credential);
      for (const scope of ['install', 'run', 'snapshot'] as const)
        expect(registration.parseConfig(route, scope)).toEqual(route);
      const local =
        descriptor.id === 'claude'
          ? { claudeBinaryPath: '/local/claude' }
          : { codexBinaryPath: '/local/codex' };
      expect(registration.parseConfig({ ...route, ...local }, 'snapshot')).toEqual(route);
    }
  });
  test(`${descriptor.id}: both registration paths refuse invalid route state`, () => {
    const invalid = [
      { ...route, baseUrl: 'https://user:secret@example.com' },
      { ...route, baseUrl: 'http://example.com:bad' },
      { ...route, credential: 'openai' },
      { baseUrl: route.baseUrl },
      { headers: route.headers },
      { credential },
      { ...route, headers: { Authorization: 'secret' } },
      { ...route, headers: { 'X-Team': 'a\r\nb' } },
      { ...route, apiKey: 'secret' },
    ];
    for (const registration of [process, inProcess]) {
      for (const scope of ['install', 'run', 'snapshot'] as const)
        for (const config of invalid)
          expect(() => registration.parseConfig(config, scope)).toThrow();
    }
    expect(() =>
      processProviderRegistration(
        { ...descriptor, credentials: { ...descriptor.credentials, defaultVendor: 'undeclared' } },
        ['provider']
      )
    ).toThrow();
  });
}
