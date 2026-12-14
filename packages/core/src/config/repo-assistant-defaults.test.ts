// @archon-test-isolated
import { beforeEach, describe, expect, test } from 'bun:test';
import { join } from 'path';
import { clearRegistry, isRegisteredProvider, registerProvider } from '@archon/providers';
import { registerBuiltinProviders, registerPiProvider } from '@archon/providers/in-process';
import { loadRepoConfig } from './config-loader';
import { InvalidConfigError } from './config-validation';
import { processProviderRegistration } from '../providers/process-registration';
import { descriptor as processFixture } from '../providers/fixtures/process-provider-data';
import { mockFsReadFile, useConfigTestEnv } from './test-harness';

describe('repository assistant defaults', () => {
  useConfigTestEnv();

  // The harness registers every bundled provider on import; these cases own the registry.
  beforeEach(() => {
    clearRegistry();
    registerBuiltinProviders();
  });

  test('keeps a plugin default its install schema declares and its run schema lacks', async () => {
    registerProvider(processProviderRegistration(processFixture, [process.execPath, 'fixture.ts']));
    mockFsReadFile.mockResolvedValue(
      Bun.YAML.stringify({
        assistants: { [processFixture.id]: { env: { TOKEN: 'private' } } },
      })
    );

    expect((await loadRepoConfig('/test/repo')).assistants?.[processFixture.id]).toEqual({
      env: { TOKEN: 'private' },
    });
  });

  test.each([
    ['maxConcurrent', 4],
    ['env', { PLANNOTATOR_REMOTE: '1' }],
  ] as const)('refuses process-scoped Pi %s with Pi not registered', async (key, value) => {
    expect(isRegisteredProvider('pi')).toBe(false);
    mockFsReadFile.mockResolvedValue(Bun.YAML.stringify({ assistants: { pi: { [key]: value } } }));

    const loading = loadRepoConfig('/test/repo');
    await expect(loading).rejects.toThrow(InvalidConfigError);
    await expect(loading).rejects.toThrow(join('/test/repo', '.archon', 'config.yaml'));
    await expect(loading).rejects.toThrow(`assistants.pi.${key}`);
    await expect(loading).rejects.toThrow('~/.archon/config.yaml');
  });

  test('keeps portable Pi defaults loadable with Pi not registered', async () => {
    const defaults = {
      model: 'google/gemini-2.5-pro',
      enableExtensions: true,
      nodes: { plan: { interactive: true } },
    };
    mockFsReadFile.mockResolvedValue(Bun.YAML.stringify({ assistants: { pi: defaults } }));

    expect((await loadRepoConfig('/test/repo')).assistants?.pi).toEqual(defaults);
  });

  // A process-scoped key can never work in a repository layer, so the refusal and its
  // global-file remedy win over the install-scope value error Pi's own parser would raise.
  test.each([
    ['maxConcurrent', 0],
    ['env', { DUMMY: 1 }],
  ] as const)(
    'refuses process-scoped Pi %s with Pi registered and an invalid value',
    async (key, value) => {
      registerPiProvider();
      expect(isRegisteredProvider('pi')).toBe(true);
      mockFsReadFile.mockResolvedValue(
        Bun.YAML.stringify({ assistants: { pi: { [key]: value } } })
      );

      const loading = loadRepoConfig('/test/repo');
      await expect(loading).rejects.toThrow(InvalidConfigError);
      await expect(loading).rejects.toThrow(`assistants.pi.${key}`);
      await expect(loading).rejects.toThrow('~/.archon/config.yaml');
    }
  );
});
