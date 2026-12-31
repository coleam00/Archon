// @archon-test-isolated
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { join } from 'path';
import { clearRegistry, getRegistration, registerProvider } from '@archon/providers';
import { descriptor as piDescriptor } from '@archon/providers/pi/descriptor';
import { registerBuiltinProviders, registerCommunityProviders } from '@archon/providers/in-process';
import { clearLoggedConfigWarnings, validateConfigMapping } from './config-file';
import { loadConfig, loadGlobalConfig, loadRepoConfig } from './config-loader';
import { InvalidConfigError } from './config-validation';
import { ConcurrencyConfigError, loadResourceCapacities, loadRunLimit } from './concurrency-config';
import { loadProviderConcurrencyCaps } from './provider-concurrency';
import { loadStoreKindSetting, loadStoreSelection } from './store-selection';
import {
  archonHome,
  matrixPolicy,
  mockFsReadFile,
  mockLogger,
  useConfigTestEnv,
} from './test-harness';
import { setPlatformPolicies } from '../platforms/registry';
import { processProviderRegistration } from '../providers/process-registration';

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

  test('a streaming entry for a platform without the setting is dropped and named; others stay', async () => {
    setPlatformPolicies([matrixPolicy, { id: 'batch-only', workspaceRetention: 'age-based' }]);
    files('streaming:\n  batch-only: stream\n  matrix-chat: batch\n  not-installed: stream\n');
    expect((await loadConfig()).streaming).toEqual({
      'matrix-chat': 'batch',
      'not-installed': 'stream',
    });
    expect(warnedKeys()).toEqual(['streaming.batch-only']);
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

  /** Warnings of one file, without logging, as `[key, kind]`. */
  const kinds = (raw: Record<string, unknown>, scope: 'global' | 'repo'): [string, string][] =>
    validateConfigMapping(raw, '/x/config.yaml', scope).warnings.map(w => [w.key, w.kind]);

  test('tells a key the other file reads from one no file reads', () => {
    expect(kinds({ commands: {}, comands: {} }, 'global')).toEqual([
      ['commands', 'other-scope'],
      ['comands', 'unknown'],
    ]);
    expect(kinds({ worktree: { baseBranch: 'dev', baseBrnch: 'dev' } }, 'global')).toEqual([
      ['worktree.baseBranch', 'other-scope'],
      ['worktree.baseBrnch', 'unknown'],
    ]);
  });

  test('warns on typos inside list entries and map entries', () => {
    expect(
      kinds(
        {
          attentionNotices: [{ platform: 'slack', destination: 'd', destinaton: 'x' }],
          tiers: { small: { provider: 'claude', model: 'm', modle: 'x' } },
        },
        'global'
      )
    ).toEqual([
      ['attentionNotices.0.destinaton', 'unknown'],
      ['tiers.small.modle', 'unknown'],
    ]);
  });

  test.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
    'a key named %s is an unknown key, not a crash',
    key => {
      const raw = JSON.parse(`{"${key}": 1, "worktree": {"${key}": 1}}`) as Record<string, unknown>;
      expect(kinds(raw, 'global')).toEqual([
        [key, 'unknown'],
        [`worktree.${key}`, 'unknown'],
      ]);
    }
  );

  test('logs the same key once per file, for each file', async () => {
    files('sharedTypoKey: 1\n', 'sharedTypoKey: 1\n');
    await loadConfig('/repo');
    await loadConfig('/repo');
    expect(warnedKeys()).toEqual(['sharedTypoKey', 'sharedTypoKey']);
  });

  test('no config value reaches a warning or a refusal', async () => {
    const secret = 'synthetic-private-marker';
    files(`unknownSecretKey: ${secret}\nconcurrency:\n  typo: ${secret}\n`);
    await loadGlobalConfig(true);
    expect(JSON.stringify(mockLogger.warn.mock.calls)).not.toContain(secret);

    for (const [global, repo] of [
      [
        `attentionNotices:\n  - {platform: slack, destination: ${secret}}\n  - {platform: slack, destination: ${secret}}\n`,
        '',
      ],
      [
        `itemTracker:\n  projects:\n    - {project: ${secret}, repo: {host: h, path: p}, keys: [{prefix: ${secret}, kind: issue}, {prefix: ${secret}-2, kind: pr}]}\n`,
        '',
      ],
      [
        `itemTracker:\n  projects:\n    - {project: ${secret}, repo: {host: h, path: p}, keys: [{prefix: a-, kind: issue}]}\n    - {project: ${secret}, repo: {host: h, path: p}, keys: [{prefix: a-, kind: issue}]}\n`,
        '',
      ],
      ['', `worktree:\n  copyFiles: [${secret}]\n  linkFiles: [${secret}]\n`],
      ['', `env:\n  TOKEN: 12345\n`],
    ]) {
      files(global as string, repo as string);
      const read = global ? loadGlobalConfig(true) : loadRepoConfig('/repo');
      const error = (await read.catch((caught: unknown) => caught)) as Error;
      expect(error).toBeInstanceOf(Error);
      expect(error.message).not.toContain(secret);
      expect(error.message).not.toContain('12345');
    }
  });

  test.each([
    ['repo', 'commands:\n  folder: 3\n', 'commands.folder', 'repo'],
    ['repo', 'defaults:\n  loadDefaultCommands: "no"\n', 'defaults.loadDefaultCommands', 'repo'],
    ['repo', 'container:\n  enabled: "yes"\n', 'container.enabled', 'repo'],
    ['repo', 'container:\n  image: 3\n', 'container.image', 'repo'],
    ['repo', 'container:\n  pidsLimit: 10.5\n', 'container.pidsLimit', 'repo'],
    ['repo', 'worktree:\n  initSubmodules: nope\n', 'worktree.initSubmodules', 'repo'],
    ['repo', 'worktree:\n  baseBranch: "  "\n', 'worktree.baseBranch', 'repo'],
    ['repo', 'worktree:\n  remote: ""\n', 'worktree.remote', 'repo'],
    ['repo', 'worktree:\n  path: " "\n', 'worktree.path', 'repo'],
    ['repo', 'worktree:\n  copyFiles: [.env, " "]\n', 'worktree.copyFiles.1', 'repo'],
    ['global', 'concurrency:\n  runs: 1.5\n', 'concurrency.runs', 'global'],
    ['global', 'concurrency:\n  runs: 0\n', 'concurrency.runs', 'global'],
    ['global', 'concurrency:\n  resources:\n    gpu: 0\n', 'concurrency.resources.gpu', 'global'],
    [
      'global',
      'concurrency:\n  providers:\n    claude: 2.5\n',
      'concurrency.providers.claude',
      'global',
    ],
    ['global', 'concurrency:\n  maxConversations:\n', 'concurrency.maxConversations', 'global'],
    [
      'global',
      'githubApp:\n  tokenRepositories:\n    acme/factory: [acme]\n',
      'githubApp.tokenRepositories.acme/factory.0',
      'global',
    ],
    [
      'global',
      'githubApp:\n  tokenRepositories:\n    _folder/My Services: [acme/widgets]\n',
      'githubApp.tokenRepositories._folder/My Services',
      'global',
    ],
    [
      'global',
      'githubApp:\n  tokenRepositories:\n    acme/factory: installation\n',
      'githubApp.tokenRepositories.acme/factory',
      'global',
    ],
    [
      'global',
      'githubApp:\n  tokenRepositories:\n    acme/*: [acme/widgets]\n',
      'githubApp.tokenRepositories.acme/*',
      'global',
    ],
    [
      'global',
      'githubApp:\n  tokenRepositories:\n    acme/factory: [acme/*]\n    Acme/Factory: []\n',
      'githubApp.tokenRepositories.Acme/Factory',
      'global',
    ],
  ])('refuses a wrong value (%s file: %j), naming %s', async (_file, text, key, where) => {
    if (where === 'repo') files('', text);
    else files(text);
    await expect(
      where === 'repo' ? loadRepoConfig('/repo') : loadGlobalConfig(true)
    ).rejects.toThrow(key);
  });

  test('a folder project is listed by its storage key', async () => {
    files('githubApp:\n  tokenRepositories:\n    _folder/my-services: [acme/*]\n');
    expect((await loadGlobalConfig(true)).githubApp?.tokenRepositories).toEqual({
      '_folder/my-services': ['acme/*'],
    });
  });

  test('worktree names and paths load without their surrounding spaces', async () => {
    files(
      '',
      'worktree:\n  baseBranch: " main "\n  remote: " upstream "\n  path: " .worktrees "\n  copyFiles: [" .env "]\n  linkFiles: [" .cache "]\n'
    );
    expect((await loadRepoConfig('/repo')).worktree).toEqual({
      baseBranch: 'main',
      remote: 'upstream',
      path: '.worktrees',
      copyFiles: ['.env'],
      linkFiles: ['.cache'],
    });
  });

  test('only an entry naming the repository root itself is refused at load', async () => {
    // `../outside` loads; copying refuses it at worktree creation.
    files('', 'worktree:\n  copyFiles: [..cache, ../outside]\n');
    expect((await loadRepoConfig('/repo')).worktree?.copyFiles).toEqual(['..cache', '../outside']);
  });

  test('a block written with nothing under it sets nothing', async () => {
    files('streaming:\nconcurrency:\nretention:\n', 'commands:\ndefaults:\n');
    await expect(loadConfig('/repo')).resolves.toBeDefined();
  });

  test('one invalid file is refused by every reader of the whole file', async () => {
    files('botName: 3\n');
    for (const read of [
      () => loadConfig(),
      () => loadStoreSelection(),
      () => loadRunLimit(),
      () => loadResourceCapacities(),
      () => loadProviderConcurrencyCaps(),
    ]) {
      await expect(read()).rejects.toThrow('botName');
    }
  });

  test('CLI route preflight reads only the store setting', async () => {
    files('botName: 3\n');
    await expect(loadStoreKindSetting()).resolves.toBe('database');
    files('store: postgres\nbotName: 3\n');
    await expect(loadStoreKindSetting()).rejects.toThrow('store');
  });

  test('a cap for a provider this host has not registered loads, and admission refuses it', async () => {
    files('concurrency:\n  providers:\n    not-installed-provider: 2\n');
    await expect(loadConfig()).resolves.toBeDefined();
    await expect(loadProviderConcurrencyCaps()).rejects.toThrow('not-installed-provider');
  });

  test('a repository process-scoped setting is refused for its scope before its value is checked', async () => {
    files('', 'assistants:\n  pi:\n    env: not-a-map\n');
    await expect(loadRepoConfig('/repo')).rejects.toThrow('~/.archon/config.yaml');
  });

  describe('a refusal never repeats the configured value and names the file', () => {
    const token = 'synthetic-secret-token-7f3a';
    const globalFile = join(archonHome, 'config.yaml');

    async function refusal(read: () => Promise<unknown>): Promise<string> {
      const error = await read().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      return (error as Error).message;
    }

    test('malformed YAML with a secret under env', async () => {
      files('', `env:\n  TOKEN: ${token}\n  broken: [\n`);
      const message = await refusal(() => loadRepoConfig('/repo'));
      expect(message).toContain(join('/repo', '.archon', 'config.yaml'));
      expect(message).not.toContain(token);
    });

    test.each([
      ['a blank copied path', `copyFiles: [${token}, " "]`, ['worktree.copyFiles.1']],
      [
        'linked paths that overlap a copied one',
        `copyFiles: [${token}]\n  linkFiles: [${token}, " ${token} "]`,
        ['linkFiles.0', 'linkFiles.1'],
      ],
      // Checked before the overlap check, so it holds with no linkFiles at all.
      ['a copied path naming the repository root', `copyFiles: [${token}, "./"]`, ['copyFiles.1']],
      ['a linked path naming the repository root', `linkFiles: ["${token}/.."]`, ['linkFiles.0']],
    ])('%s in a repository worktree block', async (_case, setting, keys) => {
      files('', `worktree:\n  ${setting}\n`);
      const message = await refusal(() => loadRepoConfig('/repo'));
      expect(message).toContain(join('/repo', '.archon', 'config.yaml'));
      for (const key of keys) expect(message).toContain(key);
      expect(message).not.toContain(token);
    });

    test('an invalid store read by CLI route preflight', async () => {
      files(`store: ${token}\n`);
      const message = await refusal(() => loadStoreKindSetting());
      expect(message).toContain(globalFile);
      expect(message).not.toContain(token);
    });

    test('a default assistant no provider registers', async () => {
      files(`defaultAssistant: ${token}\n`);
      const message = await refusal(() => loadConfig());
      expect(message).toContain(globalFile);
      expect(message).toContain('defaultAssistant');
      expect(message).not.toContain(token);
    });

    test('a repository assistant no provider registers', async () => {
      files('', `assistant: ${token}\n`);
      const message = await refusal(() => loadConfig('/repo'));
      expect(message).toContain('assistant');
      expect(message).not.toContain(token);
    });

    test('a whitespace docs path is logged by key, not by value', async () => {
      files('', 'docs:\n  path: "   "\n');
      mockLogger.warn.mockClear();
      await loadConfig('/repo');
      expect(JSON.stringify(mockLogger.warn.mock.calls)).not.toContain('"   "');
    });
  });

  test('a blank store is refused by CLI route preflight; an absent one is the database', async () => {
    files('store:\n');
    await expect(loadStoreKindSetting()).rejects.toThrow('store');
    files('botName: Archon\n');
    await expect(loadStoreKindSetting()).resolves.toBe('database');
  });

  test("an unregistered provider's settings load untouched", async () => {
    clearRegistry();
    try {
      files('assistants:\n  pi:\n    model: some-model\n    futureSetting: 1\n');
      await expect(loadProviderConcurrencyCaps()).resolves.toEqual(new Map());
    } finally {
      registerBuiltinProviders();
      registerCommunityProviders();
    }
  });

  describe('the removed Pi cap', () => {
    const refusal =
      'Invalid assistants config: assistants.pi.maxConcurrent has been removed. ' +
      'Set concurrency.providers.pi in ~/.archon/config.yaml instead, and delete this line.';
    const inFile = (path: string): string =>
      refusal.replace('Invalid assistants config:', `Invalid assistants config in '${path}':`);

    /** The Pi plugin as 0.21 shipped it: its own install schema still accepts the key. */
    function registerOlderPi(): void {
      const older = structuredClone(piDescriptor);
      const properties = older.config?.install.properties as Record<string, unknown>;
      properties.maxConcurrent = { type: 'integer' };
      registerProvider(processProviderRegistration(older, [process.execPath, 'pi.ts']));
      expect(getRegistration('pi').parseConfig({ maxConcurrent: 2 }, 'install')).toEqual({
        maxConcurrent: 2,
      });
    }

    beforeEach(() => clearRegistry());
    afterEach(() => {
      clearRegistry();
      registerBuiltinProviders();
      registerCommunityProviders();
    });

    test.each([
      ['not registered', () => undefined],
      ['registered', registerCommunityProviders],
      ['registered from an older plugin', registerOlderPi],
    ])('is refused with one text by every reader, with Pi %s', async (_case, register) => {
      register();
      for (const [value, rest] of [
        ['2', ''],
        ['0', ''],
        ['', ''],
        ['synthetic-secret-token-7f3a', ''],
        ['2', 'concurrency:\n  providers:\n    pi: 5\n'],
      ]) {
        files(`assistants:\n  pi:\n    maxConcurrent: ${value}\n${rest}`);
        const path = join(archonHome, 'config.yaml');
        for (const read of [() => loadGlobalConfig(true), () => loadStoreSelection()]) {
          const error = await read().catch((caught: unknown) => caught);
          expect(error).toBeInstanceOf(InvalidConfigError);
          expect((error as Error).message).toBe(inFile(path));
        }
        const error = await loadProviderConcurrencyCaps().catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(ConcurrencyConfigError);
        expect((error as Error).message).toContain(path);
        expect((error as Error).message).toContain(refusal);
        expect((error as Error).message).not.toContain('synthetic-secret-token-7f3a');
      }
    });

    test('is refused in a repository file with the same text', async () => {
      files('', 'assistants:\n  pi:\n    maxConcurrent: 2\n');
      const error = await loadRepoConfig('/repo').catch((caught: unknown) => caught);
      expect((error as Error).message).toBe(inFile(join('/repo', '.archon', 'config.yaml')));
    });
  });
});
