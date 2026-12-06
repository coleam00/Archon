// @archon-test-isolated
import { beforeEach, describe, expect, test } from 'bun:test';
import { clearLoggedConfigWarnings } from './config-file';
import { loadConfig, loadGlobalConfig, loadRepoConfig } from './config-loader';
import { archonHome, mockFsReadFile, mockLogger, useConfigTestEnv } from './test-harness';

/** The file text the mocked fs returns: `global` for ~/.archon/config.yaml, `repo` otherwise. */
function files(global: string, repo = ''): void {
  mockFsReadFile.mockImplementation(async (path: string) =>
    path.startsWith(archonHome) ? global : repo
  );
}

/** Key paths of every config warning logged so far. */
function warnedKeys(): string[] {
  return mockLogger.warn.mock.calls.flatMap(
    ([fields]) => (fields as { keys?: string[] }).keys ?? []
  );
}

describe('config file schema', () => {
  useConfigTestEnv();
  beforeEach(() => {
    clearLoggedConfigWarnings();
    mockLogger.warn.mockClear();
  });

  test('an unknown key loads, with a warning naming it, logged once per process', async () => {
    files('unknownTopLevelKey: 1\nconcurrency:\n  maxConversationz: 3\n');
    await loadGlobalConfig(true);
    await loadGlobalConfig(true);
    expect(warnedKeys()).toEqual(['unknownTopLevelKey', 'concurrency.maxConversationz']);
  });

  test('a key read only from the other file loads, with a warning naming it', async () => {
    files('commands:\n  folder: cmds\n', 'streaming:\n  slack: batch\n');
    await loadConfig('/repo');
    expect(warnedKeys()).toEqual(expect.arrayContaining(['commands', 'streaming']));
  });

  test('settings for a provider that is not installed are not unknown', async () => {
    files('assistants:\n  some-plugin-provider:\n    model: x\n');
    await loadConfig();
    expect(warnedKeys()).toEqual([]);
  });

  test.each([
    ['TOKEN: 12345678', 'TOKEN', '12345678'],
    ['VERSION: 1.10', 'VERSION', '1.1'],
    ['DEBUG: true', 'DEBUG', 'true'],
  ])(
    'an env value that is not a string (%s) is refused, naming the key, never the value',
    async (line, key, value) => {
      files('', `env:\n  ${line}\n`);
      const error = (await loadRepoConfig('/repo').catch(err => err)) as Error;
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toContain(`env.${key}`);
      expect(error.message).not.toContain(value);
    }
  );

  test.each([
    ['container:\n  network: host\n', 'container.network'],
    ['container:\n  memoryMb: 512.5\n', 'container.memoryMb'],
    ['container:\n  pidsLimit: 0\n', 'container.pidsLimit'],
    ['store: postgres\n', 'store'],
    ['botName: 3\n', 'botName'],
  ])('refuses %p, naming %s', async (text, key) => {
    files(text);
    await expect(loadConfig()).rejects.toThrow(key);
  });
});
