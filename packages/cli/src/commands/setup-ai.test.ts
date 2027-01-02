/**
 * Tests for the AI step of `archon setup`
 */
import { describe, it, expect, beforeEach, afterEach, spyOn, mock } from 'bun:test';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import * as prompts from '@clack/prompts';
import { removeTempTree } from '@archon/paths/test-utils';
import { clearConfigCache, loadConfig } from '@archon/core/config/config-loader';
import { projectKeyOfCodebase } from '@archon/core/credentials/selection';
import * as codebases from '@archon/core/db/codebases';
import { createCodebase } from '@archon/core/db/codebases';
import { closeDatabase } from '@archon/core/db/connection';
import { removeCredential, saveCredential, setDefault } from '@archon/core/db/named-credentials';
import * as users from '@archon/core/db/users';
import { doctorChecks, runDoctor } from '@archon/core/doctor/run';
import { createWorkflowDeps } from '@archon/core/workflows/store-adapter';
import { PI_CREDENTIALS_CHECK_ID } from '@archon/provider-contract';
import { assertRunCredentials, prepareRunAiConfiguration } from '@archon/workflows/run-preflight';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import { clearRegistry, registerProvider } from '@archon/providers';
import { descriptor } from '@archon/providers/claude/descriptor';
import { buildAiProfile, TIER_SETTINGS_PATH } from '@archon/workflows/model-validation';
import {
  buildDefaultModelChoices,
  confirmModelTiers,
  diagnoseWithSelectedModels,
  readInstallDefaultModel,
  readInstallTiersConfigured,
  selectSetupProviders,
  writeInstallDefaults,
} from './setup-ai';

describe('buildDefaultModelChoices (#1999)', () => {
  it('leads with "Keep SDK default" when no current model and ends with the free-text escape', () => {
    const choices = buildDefaultModelChoices('claude', undefined);
    expect(choices[0].value).toBe('__keep__');
    expect(choices[0].label).toBe('Keep SDK default');
    expect(choices[choices.length - 1].value).toBe('__custom__');
  });

  it('surfaces the current model in the keep option label on re-run', () => {
    const choices = buildDefaultModelChoices('claude', 'opus');
    expect(choices[0].label).toBe('Keep current (opus)');
  });

  it('suggests exactly the built-in tier models between keep and custom', () => {
    for (const provider of ['claude', 'codex']) {
      const { aliases } = buildAiProfile(provider);
      const suggested = buildDefaultModelChoices(provider, undefined)
        .slice(1, -1)
        .map(c => c.value);
      expect(new Set(suggested)).toEqual(
        new Set([aliases.small.model, aliases.medium.model, aliases.large.model])
      );
      expect(suggested).toHaveLength(3);
    }
  });

  it("marks Claude's SDK-default model", () => {
    const medium = buildAiProfile('claude').aliases.medium.model;
    const choice = buildDefaultModelChoices('claude', undefined).find(c => c.value === medium);
    expect(choice?.hint).toContain('SDK default');
  });

  it('offers only keep and custom for a provider without built-in tiers', () => {
    const values = buildDefaultModelChoices('some-future-provider', undefined).map(c => c.value);
    expect(values).toEqual(['__keep__', '__custom__']);
  });
});

describe('writeInstallDefaults (#1999)', () => {
  const baseAi = {
    claude: true,
    codex: false,
    pi: false,
    defaultAssistant: 'claude',
  };

  it('writes provider + model together when a chat model was chosen', async () => {
    const calls: [string, string | undefined][] = [];
    const written = await writeInstallDefaults(
      { ...baseAi, defaultModel: 'opus' },
      async (provider, model) => {
        calls.push([provider, model]);
      }
    );
    expect(written).toBe(true);
    expect(calls).toEqual([['claude', 'opus']]);
  });

  it('writes defaultAssistant alone when the model was skipped (stale-config guard)', async () => {
    // The .env DEFAULT_AI_ASSISTANT is fallback-only, so skipping the model
    // must still record the wizard's fresh selection in config.yaml.
    const calls: [string, string | undefined][] = [];
    const written = await writeInstallDefaults(baseAi, async (provider, model) => {
      calls.push([provider, model]);
    });
    expect(written).toBe(true);
    expect(calls).toEqual([['claude', undefined]]);
  });

  it('does not write when no provider was selected', async () => {
    const calls: unknown[] = [];
    const written = await writeInstallDefaults(
      { ...baseAi, defaultAssistant: undefined },
      async (...args) => {
        calls.push(args);
      }
    );
    expect(written).toBe(false);
    expect(calls).toEqual([]);
  });

  it('is non-fatal when the write fails (env write already succeeded)', async () => {
    const written = await writeInstallDefaults({ ...baseAi, defaultModel: 'opus' }, async () => {
      throw Object.assign(new Error('read-only fs'), { code: 'EROFS' });
    });
    expect(written).toBe(false);
  });
});

describe('readInstallDefaultModel (#1999)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'archon-default-model-'));
  });

  afterEach(async () => {
    await removeTempTree(tmpDir);
  });

  const configAt = (content: string): string => {
    const path = join(tmpDir, 'config.yaml');
    writeFileSync(path, content);
    return path;
  };

  it('returns the configured model from assistants.<provider>.model', () => {
    const path = configAt(
      'assistants:\n  claude:\n    model: opus\n  codex:\n    model: gpt-5.5\n'
    );
    expect(readInstallDefaultModel('claude', path)).toBe('opus');
    expect(readInstallDefaultModel('codex', path)).toBe('gpt-5.5');
  });

  it('returns undefined when the config file does not exist', () => {
    expect(readInstallDefaultModel('claude', join(tmpDir, 'missing.yaml'))).toBeUndefined();
  });

  it('returns undefined when the provider has no model entry', () => {
    const path = configAt('assistants:\n  claude:\n    settingSources:\n      - project\n');
    expect(readInstallDefaultModel('claude', path)).toBeUndefined();
    expect(readInstallDefaultModel('codex', path)).toBeUndefined();
  });

  it('treats inherit / empty / non-string models as unset', () => {
    expect(
      readInstallDefaultModel('claude', configAt('assistants:\n  claude:\n    model: inherit\n'))
    ).toBeUndefined();
    expect(
      readInstallDefaultModel('claude', configAt('assistants:\n  claude:\n    model: ""\n'))
    ).toBeUndefined();
    expect(
      readInstallDefaultModel('claude', configAt('assistants:\n  claude:\n    model: 42\n'))
    ).toBeUndefined();
  });

  it.each([
    ':: not yaml ::\n\t{ nope',
    'store: postgres\nassistants:\n  claude:\n    model: opus\n',
  ])('reports a file that does not load, naming it, and shows no saved value: %j', content => {
    const warning = spyOn(prompts.log, 'warning').mockImplementation(() => undefined);
    const path = configAt(content);
    try {
      expect(readInstallDefaultModel('claude', path)).toBeUndefined();
      expect(readInstallTiersConfigured(path)).toBe(false);
      expect(warning).toHaveBeenCalledWith(expect.stringContaining(path));
    } finally {
      warning.mockRestore();
    }
  });
});

describe('setup provider selection', () => {
  it('an explicit selection installs without asking', async () => {
    const install = mock(async (_ids: readonly string[]) => undefined);
    const ask = mock(async () => ['claude']);
    expect(await selectSetupProviders(['codex'], install, ask)).toEqual(['codex']);
    expect(install).toHaveBeenCalledWith(['codex']);
    expect(ask).not.toHaveBeenCalled();
  });

  it('the maintained-provider multiselect drives installation', async () => {
    const prompt = spyOn(prompts, 'multiselect').mockResolvedValue(['codex', 'pi']);
    const install = mock(async (_ids: readonly string[]) => undefined);
    try {
      expect(await selectSetupProviders(undefined, install)).toEqual(['codex', 'pi']);
      expect(install).toHaveBeenCalledWith(['codex', 'pi']);
      expect(prompt.mock.calls[0][0].options.map(option => option.value)).toEqual([
        'claude',
        'codex',
        'pi',
      ]);
    } finally {
      prompt.mockRestore();
    }
  });

  it('an empty selection installs nothing and prints the install command', async () => {
    const install = mock(async (_ids: readonly string[]) => undefined);
    const warning = spyOn(prompts.log, 'warning').mockImplementation(() => undefined);
    try {
      expect(await selectSetupProviders([], install)).toEqual([]);
      expect(install).not.toHaveBeenCalled();
      expect(warning.mock.calls.flat().join('')).toContain('archon provider add');
    } finally {
      warning.mockRestore();
    }
  });

  it('validates the whole selection before installing and propagates install failure', async () => {
    const install = mock(async (_ids: readonly string[]) => {
      throw new Error('download failed');
    });
    await expect(selectSetupProviders(['codex', 'unknown'], install)).rejects.toThrow(
      'Unknown maintained provider'
    );
    expect(install).not.toHaveBeenCalled();
    await expect(selectSetupProviders(['codex'], install)).rejects.toThrow('download failed');
  });
});

describe('diagnoseWithSelectedModels', () => {
  const savedHome = process.env.ARCHON_HOME;
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'setup-diagnose-'));
    process.env.ARCHON_HOME = join(root, 'home');
    setPlatformPolicies([]);
    clearConfigCache();
    clearRegistry();
  });

  afterEach(async () => {
    clearRegistry();
    clearConfigCache();
    if (savedHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = savedHome;
    await removeTempTree(root);
  });

  // `archon setup --cwd` targets a repository other than the process directory.
  it('diagnoses a provider with the model a tier of the setup target binds', async () => {
    registerProvider({
      ...descriptor,
      id: 'fixture',
      builtIn: false,
      credentials: { kind: 'static', specs: [], vendorFor: () => undefined },
      parseConfig: raw => raw,
      factory: () => ({
        diagnose: async ({ model }) => ({
          checks: [{ id: 'model', label: 'Model', status: 'ok', message: `got ${String(model)}` }],
        }),
        checkCredential: async () => ({ state: 'not_checked', source: 'native' }),
        listModels: async () => ({ state: 'unsupported' }),
        getType: () => 'fixture',
        getCapabilities: () => descriptor.capabilities,
        async *sendQuery() {
          throw new Error('unused');
        },
      }),
    });
    const target = join(root, 'target');
    mkdirSync(join(target, '.archon'), { recursive: true });
    writeFileSync(
      join(target, '.archon/config.yaml'),
      'defaults:\n  loadDefaultWorkflows: false\ntiers:\n  large:\n    provider: fixture\n    model: x\n'
    );
    expect(await diagnoseWithSelectedModels(target)('fixture')).toEqual([
      { label: 'fixture (x): Model', status: 'pass', message: 'got x' },
    ]);
  });

  // The stored key is the project's own default, so each of the three must find the project.
  it.each([
    ['a tier', '    model: large\n', 'google/model'],
    ["Pi's own default model", '    provider: pi\n', undefined],
  ])(
    'setup, doctor and run preflight agree on a stored Pi key for %s',
    async (_case, node, tierModel) => {
      const savedDatabaseUrl = process.env.DATABASE_URL;
      process.env.DATABASE_URL = '';
      registerProvider({
        ...descriptor,
        id: 'pi',
        builtIn: false,
        credentials: {
          kind: 'static',
          specs: [{ vendor: 'google', displayName: 'Google', kinds: ['api_key'] }],
          vendorFor: model => (model?.startsWith('google/') ? 'google' : undefined),
        },
        parseConfig: raw => raw,
        factory: () => ({
          resolveCredentialModel: async () => 'google/native-default',
          diagnose: async () => ({
            checks: [
              {
                id: PI_CREDENTIALS_CHECK_ID,
                label: 'Credentials',
                status: 'fail',
                message: 'no native login',
                remedy: 'log in',
              },
            ],
          }),
          checkCredential: async () => ({ state: 'not_connected', source: 'native' }),
          listModels: async () => ({ state: 'unsupported' }),
          getType: () => 'pi',
          getCapabilities: () => descriptor.capabilities,
          async *sendQuery() {
            throw new Error('unused');
          },
        }),
      });
      const home = join(root, 'home');
      const target = join(root, 'target');
      const inside = join(target, 'sub');
      mkdirSync(inside, { recursive: true });
      execFileSync('git', ['init', '--quiet', target]);
      mkdirSync(join(home, 'workflows'), { recursive: true });
      writeFileSync(
        join(home, 'config.yaml'),
        `defaults:\n  loadDefaultWorkflows: false\n${
          tierModel ? `tiers:\n  large:\n    provider: pi\n    model: ${tierModel}\n` : ''
        }`
      );
      writeFileSync(
        join(home, 'workflows/probe.yaml'),
        `name: probe\ndescription: Fixture\nnodes:\n  - id: ai\n    prompt: hello\n${node}`
      );
      try {
        const project = await createCodebase({
          name: 'target',
          default_cwd: target,
          repository_url: 'https://github.com/acme/target',
        });
        await saveCredential({
          vendor: 'google',
          name: 'work',
          kind: 'api_key',
          apiKey: 'not-a-real-key',
        });
        const projectKey = await projectKeyOfCodebase(project.id);
        await setDefault({ vendor: 'google', projectKey, name: 'work', setBy: 'operator' });

        const deps = createWorkflowDeps();
        const { workflows } = await discoverWorkflowsWithConfig(target, () => loadConfig(target));
        const probe = workflows.find(({ workflow }) => workflow.name === 'probe');
        if (!probe) throw new Error('probe did not load');
        const prepared = await prepareRunAiConfiguration(deps, probe.workflow, target, {
          codebaseId: project.id,
        });
        const preflight = () => assertRunCredentials(deps, prepared, { cwd: target });
        const doctor = async (cwd: string) => {
          const all = doctorChecks({
            host: {
              readHolds: () => Promise.reject(new Error('unused')),
              openRecords: async () => ({ codebases, users }),
              forgeCredentialEnv: () => Promise.reject(new Error('unused')),
            },
            actor: { kind: 'operator' },
            env: process.env,
            version: '0.0.0',
            folder: {
              cwd,
              cwdEnvStrip: { cwd, files: [], keys: [], installKeys: [], telemetryKeys: [] },
              bundledSkillFiles: {},
            },
          });
          return (
            await runDoctor({} as Parameters<typeof runDoctor>[0], {
              'provider-pi': all['provider-pi'],
            })
          ).healthy;
        };
        const setup = async () =>
          (await diagnoseWithSelectedModels(target)('pi')).map(({ status }) => status);

        expect((await preflight()).credentials).toEqual([]);
        expect(await setup()).toEqual(['pass']);
        expect(await doctor(target)).toBe(true);
        expect(await doctor(inside)).toBe(true);

        await removeCredential('google', 'work');
        await expect(preflight()).rejects.toThrow('Credential preflight failed');
        expect(await setup()).toEqual(['fail']);
        expect(await doctor(target)).toBe(false);
      } finally {
        await closeDatabase();
        if (savedDatabaseUrl === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = savedDatabaseUrl;
      }
    }
  );
});

describe('confirmModelTiers', () => {
  let home: string;
  let prevHome: string | undefined;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'archon-setup-tiers-'));
    prevHome = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = home;
  });
  afterEach(() => {
    if (prevHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = prevHome;
    removeTempTree(home);
  });

  it('for a provider without built-in tiers, names the tiers chat and titles use, that one tier is enough, and where to set it', async () => {
    const warning = spyOn(prompts.log, 'warning').mockImplementation(() => undefined);
    try {
      await confirmModelTiers('pi');
      const text = warning.mock.calls.flat().join('');
      expect(text).toContain("chat uses the 'large' tier");
      expect(text).toContain("conversation titles the 'small' tier");
      expect(text).toContain('one tier is enough');
      expect(text).toContain(TIER_SETTINGS_PATH);
      expect(text).toContain('archon ai tier set <tier> pi <model>');
    } finally {
      warning.mockRestore();
    }
  });
});
