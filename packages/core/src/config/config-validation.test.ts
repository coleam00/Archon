// @archon-test-isolated
import { describe, test, expect } from 'bun:test';
import { join } from 'path';
import { loadGlobalConfig, loadRepoConfig, updateGlobalConfig } from './config-loader';
import { InvalidConfigError } from './config-validation';
import { loadRetentionDays } from './retention-config';
import { archonHome, mockFsReadFile, mockFsWriteFile, useConfigTestEnv } from './test-harness';

describe('config validation', () => {
  useConfigTestEnv();

  describe('retention.days', () => {
    test('defaults to 14 days with no config file or no key', async () => {
      mockFsReadFile.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
      expect(await loadRetentionDays()).toBe(14);
      mockFsReadFile.mockResolvedValue('retention:\n');
      expect(await loadRetentionDays()).toBe(14);
    });

    test.each([
      ['30', 30],
      ['false', false],
    ] as const)('reads %s', async (value, expected) => {
      mockFsReadFile.mockResolvedValue(`retention:\n  days: ${value}\n`);
      expect(await loadRetentionDays()).toBe(expected);
    });

    test.each(['0', '-1', '1.5', 'off', 'true'])('refuses %s, naming the key', async value => {
      mockFsReadFile.mockResolvedValue(`retention:\n  days: ${value}\n`);
      await expect(loadRetentionDays()).rejects.toThrow('retention');
    });

    test('refuses an unknown key rather than leave the default window on', async () => {
      mockFsReadFile.mockResolvedValue('retention:\n  dayz: false\n');
      await expect(loadRetentionDays()).rejects.toThrow('retention');
    });
  });

  describe('assistants validation', () => {
    test('global config refuses to load an effort the provider would drop', async () => {
      mockFsReadFile.mockResolvedValue(`
assistants:
  codex:
    modelReasoningEffort: extreme
`);

      await expect(loadGlobalConfig()).rejects.toThrow(
        /assistants\.codex\.modelReasoningEffort.*minimal, low, medium, high, xhigh, max/
      );
      await expect(loadGlobalConfig()).rejects.toThrow(join(archonHome, 'config.yaml'));
    });

    test('repo config refuses to load an unknown provider setting', async () => {
      mockFsReadFile.mockResolvedValue(`
assistants:
  claude:
    modle: sonnet
`);

      await expect(loadRepoConfig('/test/repo')).rejects.toThrow(
        /assistants\.claude\.modle.*unknown provider setting/
      );
    });

    test('repo config refuses a settingSources entry Claude does not honour', async () => {
      mockFsReadFile.mockResolvedValue(`
assistants:
  claude:
    settingSources:
      - projekt
`);

      await expect(loadRepoConfig('/test/repo')).rejects.toThrow(
        /assistants\.claude\.settingSources\.0.*'project' or 'user'/
      );
    });

    test.each([
      ['maxConcurrent', 4],
      ['env', { PLANNOTATOR_REMOTE: '1' }],
    ] as const)(
      'repo config refuses process-scoped Pi %s with a global-config remedy',
      async (key, value) => {
        mockFsReadFile.mockResolvedValue(
          Bun.YAML.stringify({ assistants: { pi: { [key]: value } } })
        );

        const loading = loadRepoConfig('/test/repo');
        await expect(loading).rejects.toThrow(InvalidConfigError);
        await expect(loading).rejects.toThrow(join('/test/repo', '.archon', 'config.yaml'));
        await expect(loading).rejects.toThrow(`assistants.pi.${key}`);
        await expect(loading).rejects.toThrow('~/.archon/config.yaml');
      }
    );

    test('repo config accepts portable Pi model and extension defaults', async () => {
      const defaults = {
        model: 'google/gemini-2.5-pro',
        enableExtensions: true,
        interactive: false,
        extensionFlags: { plan: false, profile: 'Default' },
        nodes: {
          plan: { interactive: true, extensionFlags: { plan: true } },
          implement: { enableExtensions: false },
        },
      };
      mockFsReadFile.mockResolvedValue(Bun.YAML.stringify({ assistants: { pi: defaults } }));

      expect((await loadRepoConfig('/test/repo')).assistants?.pi).toEqual(defaults);
    });

    test('keeps process-scoped Pi defaults loadable and writable in global config', async () => {
      mockFsReadFile.mockResolvedValue(`
assistants:
  pi:
    env:
      PLANNOTATOR_REMOTE: '1'
      KEEP_ME: 'yes'
    maxConcurrent: 4
`);

      const config = await loadGlobalConfig();
      expect(config.assistants?.pi).toEqual({
        env: { PLANNOTATOR_REMOTE: '1', KEEP_ME: 'yes' },
        maxConcurrent: 4,
      });

      await updateGlobalConfig({ assistants: { pi: { maxConcurrent: 2 } } });
      await updateGlobalConfig({ assistants: { pi: { env: { PLANNOTATOR_REMOTE: '0' } } } });
      expect(
        mockFsWriteFile.mock.calls.map(([, content]) => Bun.YAML.parse(content))
      ).toMatchObject([
        {
          assistants: {
            pi: { env: { PLANNOTATOR_REMOTE: '1', KEEP_ME: 'yes' }, maxConcurrent: 2 },
          },
        },
        { assistants: { pi: { env: { PLANNOTATOR_REMOTE: '0' }, maxConcurrent: 4 } } },
      ]);
    });

    // Archon owns the embedded OpenCode runtime, so a server URL has no consumer.
    test('rejects an OpenCode server URL as an unknown setting', async () => {
      mockFsReadFile.mockResolvedValue(`
assistants:
  opencode:
    model: anthropic/claude-3-5-sonnet
    baseUrl: http://localhost:4096
`);

      await expect(loadGlobalConfig()).rejects.toThrow(
        /assistants\.opencode\.baseUrl.*unknown provider setting/
      );
    });

    test.each([
      ['an empty assistants block', 'assistants:\n'],
      ['an empty provider block', 'assistants:\n  codex:\n'],
    ])('loads a config with %s', async (_label, yaml) => {
      mockFsReadFile.mockResolvedValue(yaml);

      await expect(loadGlobalConfig()).resolves.toBeDefined();
    });

    test('keeps an unregistered provider entry passing through unvalidated', async () => {
      mockFsReadFile.mockResolvedValue(`
assistants:
  nonesuch:
    modelReasoningEffort: extreme
`);

      const config = await loadGlobalConfig();
      expect(config.assistants?.nonesuch).toEqual({ modelReasoningEffort: 'extreme' });
    });

    // The settings API validates its body as `record(string, unknown)`, so any
    // key and value can reach updateGlobalConfig at runtime even though the
    // typed provider defaults would reject a misspelled effort value.
    test('refuses to persist assistant defaults the loaders would then reject', async () => {
      mockFsReadFile.mockResolvedValue('');

      const misspelled: Record<string, unknown> = { modelReasoningEfort: 'high' };
      await expect(updateGlobalConfig({ assistants: { codex: misspelled } })).rejects.toThrow(
        /assistants\.codex\.modelReasoningEfort.*unknown provider setting/
      );
      expect(mockFsWriteFile).not.toHaveBeenCalled();
    });

    // Settings API and `archon ai tier/alias set` all write through
    // updateGlobalConfig, so validating the file on read would lock the
    // operator out of repairing it through Archon.
    test('repairs an invalid assistant default already in the file', async () => {
      mockFsReadFile.mockResolvedValue(`
assistants:
  codex:
    modelReasoningEffort: extreme
`);

      await updateGlobalConfig({ assistants: { codex: { modelReasoningEffort: 'high' } } });

      expect(mockFsWriteFile).toHaveBeenCalledTimes(1);
      const writtenContent = mockFsWriteFile.mock.calls[0]?.[1] as string;
      expect(writtenContent).toContain('high');
      expect(writtenContent).not.toContain('extreme');
    });

    test('refuses an unrelated edit that leaves an invalid assistant default in place', async () => {
      mockFsReadFile.mockResolvedValue(`
assistants:
  codex:
    modelReasoningEffort: extreme
`);

      await expect(
        updateGlobalConfig({ tiers: { large: { provider: 'claude', model: 'opus' } } })
      ).rejects.toThrow(/assistants\.codex\.modelReasoningEffort/);
      expect(mockFsWriteFile).not.toHaveBeenCalled();
    });
  });
});
