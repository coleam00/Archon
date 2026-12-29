/**
 * Tests for setup command utility functions
 */
import { describe, it, expect, beforeEach, afterEach, spyOn, mock } from 'bun:test';
import { existsSync, readFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { bootstrapProjectConfig, configureDocsPath, setupCommand } from './setup';
import { aiDefaultCommand } from './ai';
import { registerInProcessProviders, registerPiProvider } from '@archon/providers/in-process';
import { clearRegistry, getRegisteredProviders, registerProvider } from '@archon/providers';
import { collectAIConfig } from './setup-ai';
import * as setupAi from './setup-ai';
import * as providerAuth from './setup-provider-auth';
import * as doctorModule from './doctor';
import * as prompts from '@clack/prompts';
import * as platformRegistry from '@archon/core/platforms/registry';
import { removeTempTree } from '@archon/paths/test-utils';
import { loadRepoConfig } from '@archon/core/config/config-loader';
import { collectPlatforms } from './setup-platforms';
import { parse as parseDotenv } from 'dotenv';

describe('setup platform selection', () => {
  it.each([[], ['github'], ['slack'], ['github', 'slack']].map(selected => ({ selected })))(
    'collects the selected platforms: %j',
    async ({ selected }) => {
      const selection = spyOn(prompts, 'multiselect').mockResolvedValue(selected);
      try {
        expect(await collectPlatforms()).toEqual({
          github: selected.includes('github'),
          slack: selected.includes('slack'),
        });
        expect(selection).toHaveBeenCalledWith({
          message:
            'Which chat adapters do you want to connect? (all optional — Archon works as CLI + skill without any)\n(↑↓ navigate, space select, enter confirm)',
          options: [
            { value: 'github', label: 'GitHub', hint: 'Respond to issues/PRs via webhooks' },
            { value: 'slack', label: 'Slack', hint: 'Workspace app with Socket Mode' },
          ],
          required: false,
        });
      } finally {
        selection.mockRestore();
      }
    }
  );
});

// Test directory for file operations
const TEST_DIR = join(tmpdir(), 'archon-setup-test-' + Date.now());

describe('setup command', () => {
  beforeEach(() => {
    // Create test directory
    mkdirSync(TEST_DIR, { recursive: true });
  });

  afterEach(async () => {
    await removeTempTree(TEST_DIR);
  });

  describe('configureDocsPath', () => {
    beforeEach(() => {
      spyOn(prompts, 'confirm').mockResolvedValue(true);
      spyOn(prompts, 'text').mockResolvedValue('docs/');
      spyOn(prompts, 'note').mockImplementation(() => undefined);
    });

    afterEach(() => {
      mock.restore();
    });

    it('writes the docs path after bootstrap while preserving the template', async () => {
      const { path } = bootstrapProjectConfig(TEST_DIR);
      const template = readFileSync(path, 'utf-8');

      await configureDocsPath(TEST_DIR);

      const written = readFileSync(path, 'utf-8');
      expect(written.startsWith(template)).toBe(true);
      expect(written).toContain('#   docs:');
      expect(Bun.YAML.parse(written)).toEqual({ docs: { path: 'docs/' } });
      expect(prompts.note).not.toHaveBeenCalled();
    });

    it.each([
      'docs:\n  path: existing/\n',
      '"docs": null\n',
      'docs: null\ndocs: null\n',
      '{docs: {path: existing/}}\n',
      'docs:\n  path: existing/\n...\n',
      'key: &key docs\n*key : {path: existing/}\n',
      '? [docs]\n: {path: existing/}\n',
      'defaults: &defaults {docs: {path: existing/}}\n<<: *defaults\n',
      '%YAML 1.1\n---\ndefaults: &defaults {docs: {path: existing/}}\n<<: *defaults\n',
      'defaults: &defaults {docs: {path: existing/}}\n<<: [*defaults]\n',
      '<<: {docs: {path: existing/}}\n',
      '!!str docs: {path: existing/}\n',
      '? >-\n  docs\n: {path: existing/}\n',
      'defaults: &defaults {docs: {path: inherited/}}\n<<: *defaults\ndocs: {path: existing/}\n',
    ])('preserves an active docs key and asks for a manual edit: %s', async docs => {
      const { path } = bootstrapProjectConfig(TEST_DIR);
      const existing = readFileSync(path, 'utf-8') + docs;
      writeFileSync(path, existing);

      await configureDocsPath(TEST_DIR);

      expect(readFileSync(path, 'utf-8')).toBe(existing);
      expect(prompts.note).toHaveBeenCalledWith(
        `A "docs:" key already exists in ${path}.\nEdit it manually to set path: docs/`,
        'Docs path not written'
      );
    });

    it('preserves other settings and comments containing docs:', async () => {
      const { path } = bootstrapProjectConfig(TEST_DIR);
      const existing = '# docs: example\nassistants:\n  claude:\n    model: opus\n';
      writeFileSync(path, existing);

      await configureDocsPath(TEST_DIR);

      const written = readFileSync(path, 'utf-8');
      expect(written.startsWith(existing)).toBe(true);
      expect(Bun.YAML.parse(written)).toEqual({
        assistants: { claude: { model: 'opus' } },
        docs: { path: 'docs/' },
      });
    });

    it.each(['docs\\team', 'docs\\guide', 'docs/"quoted"', 'docs/line\nbreak'])(
      'round-trips the selected path through the repository loader: %s',
      async docsPath => {
        bootstrapProjectConfig(TEST_DIR);
        spyOn(prompts, 'text').mockResolvedValue(docsPath);

        await configureDocsPath(TEST_DIR);

        expect((await loadRepoConfig(TEST_DIR)).docs?.path).toBe(docsPath);
      }
    );

    it.each([
      '# docs: example\n{assistants: {claude: {model: opus}}}\n',
      '# docs: example\n{assistants: {claude: {model: opus}},} # trailing comment\n',
      '# docs: example\nassistants:\n  claude:\n    model: opus\n...\n# after document\n',
      '# docs: example\nassistants:\n  claude:\n    model: opus\n',
      'assistants: {}\nassistants: {claude: {model: opus}}\n',
      'key: &key other\n*key : value\n',
      '? [other]\n: value\n',
      '? {other: key}\n: value\n',
      '# docs: example\n',
      '',
      '%YAML 1.1\n---\nassistants:\n  claude:\n    model: opus\n',
      '%YAML 1.1\n---\n{assistants: {claude: {model: opus}}}\n',
      '%YAML 1.1\n---\nassistants: {claude: {model: opus}}\n',
      '%YAML 1.1\n---\nassistants:\n  claude:\n    model: opus\n...\n',
      '%YAML 1.2\n---\nassistants: {claude: {model: opus}}\n',
      '!!map {assistants: {claude: {model: opus}}}\n',
      '---\n',
      '---\n# empty\n',
      '---\n# empty\n...\n# after document\n',
      'null # empty\n',
      '~ # empty\n',
      '!!null null # empty\n',
      '%YAML 1.1\n---\n# empty\n',
      '%YAML 1.2\n---\n# empty\n',
    ])('adds docs within the existing YAML document: %j', async existing => {
      const { path } = bootstrapProjectConfig(TEST_DIR);
      writeFileSync(path, existing);
      const before = await loadRepoConfig(TEST_DIR);

      await configureDocsPath(TEST_DIR);

      expect(await loadRepoConfig(TEST_DIR)).toEqual({ ...before, docs: { path: 'docs/' } });
      const written = readFileSync(path, 'utf-8');
      for (const line of existing.split('\n')) {
        const comment = line.indexOf('#');
        if (comment !== -1) expect(written).toContain(line.slice(comment));
        if (line.startsWith('%YAML')) expect(written).toContain(line);
      }
    });

    it('refuses an edit that would change another value, leaving the file as it was', async () => {
      const { path } = bootstrapProjectConfig(TEST_DIR);
      // YAML 1.1 reads 1:20 as a sexagesimal number; re-serialized, it reads as another value.
      const existing = '%YAML 1.1\n---\nenv:\n  START_TIME: 1:20\n';
      writeFileSync(path, existing);

      await configureDocsPath(TEST_DIR);

      expect(readFileSync(path, 'utf-8')).toBe(existing);
      expect(prompts.note).toHaveBeenCalledWith(expect.any(String), 'Docs path not written');
    });

    it('reports malformed YAML without changing the file', async () => {
      const { path } = bootstrapProjectConfig(TEST_DIR);
      const existing = 'assistants: [\n';
      writeFileSync(path, existing);
      const cancel = spyOn(prompts, 'cancel').mockImplementation(() => undefined);

      await expect(configureDocsPath(TEST_DIR)).rejects.toMatchObject({ exitCode: 1 });

      expect(readFileSync(path, 'utf-8')).toBe(existing);
      expect(cancel).toHaveBeenCalledWith(expect.stringContaining('Could not write docs config:'));
    });
  });

  describe('bootstrapProjectConfig', () => {
    it('creates .archon/config.yaml when it does not exist', () => {
      const target = join(TEST_DIR, 'bootstrap-target');
      mkdirSync(target, { recursive: true });

      const result = bootstrapProjectConfig(target);

      expect(result.state).toBe('created');
      expect(result.path).toBe(join(target, '.archon', 'config.yaml'));
      expect(existsSync(result.path)).toBe(true);
      const content = readFileSync(result.path, 'utf-8');
      // Must be valid YAML — comment lines only — so loaders treat it as empty.
      expect(content.split('\n').every(line => line === '' || line.startsWith('#'))).toBe(true);
      expect(content).toContain('Project-scoped Archon config');
      expect(content).toContain('archon.diy/reference/configuration');
    });

    it('creates the .archon directory if missing (idempotent on parent)', () => {
      const target = join(TEST_DIR, 'bootstrap-no-archon-dir');
      mkdirSync(target, { recursive: true });
      // Do NOT pre-create .archon — bootstrap must create it

      const result = bootstrapProjectConfig(target);

      expect(result.state).toBe('created');
      expect(existsSync(join(target, '.archon'))).toBe(true);
    });

    it('is idempotent — leaves an existing config untouched', () => {
      const target = join(TEST_DIR, 'bootstrap-existing');
      const archonDir = join(target, '.archon');
      mkdirSync(archonDir, { recursive: true });
      const userContent = '# my custom config\nassistants:\n  claude:\n    model: opus\n';
      writeFileSync(join(archonDir, 'config.yaml'), userContent);

      const result = bootstrapProjectConfig(target);

      expect(result.state).toBe('existed');
      const after = readFileSync(join(archonDir, 'config.yaml'), 'utf-8');
      expect(after).toBe(userContent);
    });

    it('returns failed state without throwing when the target path is unwritable', () => {
      // Pointing at a path inside a non-existent parent that mkdirSync can
      // create succeeds. Use a deeply-nested path inside a regular file
      // (which fs cannot mkdir into) to force a real failure.
      const blocker = join(TEST_DIR, 'blocker-file');
      writeFileSync(blocker, 'not a directory');
      // mkdir under a file path fails with ENOTDIR — that's the failure mode
      // we want to model (read-only FS, permission denied, etc.).
      const result = bootstrapProjectConfig(blocker);

      expect(result.state).toBe('failed');
      if (result.state === 'failed') {
        expect(result.error.length).toBeGreaterThan(0);
      }
    });
  });
});
describe('setup provider selection', () => {
  it.each(['fresh', 'add'] as const)(
    '%s setup uses diagnostics and persists the selected default for multiple providers',
    async mode => {
      const root = mkdtempSync(join(tmpdir(), 'archon-setup-providers-'));
      const savedEnv = { ...process.env };
      delete process.env.DEFAULT_AI_ASSISTANT;
      process.env.HOME = root;
      process.env.USERPROFILE = root;
      process.env.ARCHON_HOME = join(root, 'archon');
      if (mode === 'add') {
        mkdirSync(join(root, 'archon'));
        writeFileSync(join(root, 'archon', '.env'), 'SLACK_BOT_TOKEN=preserved\n');
      }
      const selection = spyOn(prompts, 'select').mockImplementation(async options => {
        const wanted =
          options.message === 'What would you like to do?'
            ? 'add'
            : options.message.startsWith('How do you want')
              ? 'global'
              : options.message.startsWith('Which should')
                ? 'codex'
                : '__keep__';
        const chosen = options.options.find(option => option.value === wanted);
        if (!chosen) throw new Error(`Unexpected prompt: ${options.message}`);
        return chosen.value;
      });
      const input = spyOn(prompts, 'text').mockResolvedValue('');
      const confirm = spyOn(prompts, 'confirm').mockImplementation(
        async options => options.message === 'Run `archon doctor` now to verify your setup?'
      );
      const detect = spyOn(providerAuth, 'detectClaudeExecutablePath').mockReturnValue(null);
      const info = spyOn(prompts.log, 'info').mockImplementation(() => undefined);
      const install = mock(async (_ids: readonly string[]) => undefined);
      const diagnose = mock(async (id: string) => [
        { label: id, status: 'pass' as const, message: 'provider-owned check' },
      ]);
      const originalCollect = collectAIConfig;
      const collect = spyOn(setupAi, 'collectAIConfig').mockImplementation(options =>
        originalCollect(options, install, diagnose)
      );
      const platforms = spyOn(prompts, 'multiselect').mockResolvedValue([]);
      const doctor = spyOn(doctorModule, 'doctorCommand').mockResolvedValue(0);
      try {
        expect(await setupCommand({ repoPath: root, providers: ['claude', 'codex'] })).toBe(0);
        expect(detect).toHaveBeenCalled();
        expect(doctor).toHaveBeenCalledWith();
        expect(process.env).toMatchObject({ DEFAULT_AI_ASSISTANT: 'codex' });
        expect(install).toHaveBeenCalledWith(['claude', 'codex']);
        expect(diagnose.mock.calls).toEqual([['claude'], ['codex']]);
        expect(info.mock.calls.flat().join('')).toContain('provider-owned check');
        const written = Bun.YAML.parse(readFileSync(join(root, 'archon', 'config.yaml'), 'utf8'));
        expect(written).toMatchObject({ defaultAssistant: 'codex' });
        if (mode === 'add') {
          expect(readFileSync(join(root, 'archon', '.env'), 'utf8')).toContain(
            'SLACK_BOT_TOKEN=preserved'
          );
        }
      } finally {
        for (const spy of [selection, input, confirm, detect, info, collect, platforms, doctor])
          spy.mockRestore();
        // Restore in place: replacing process.env leaves Bun's native env holding the
        // temp root, which os.homedir() still reads through USERPROFILE on Windows.
        for (const key of Object.keys(process.env)) {
          if (!(key in savedEnv)) delete process.env[key];
        }
        Object.assign(process.env, savedEnv);
        await removeTempTree(root);
      }
    }
  );
});

describe('setup default assistant on a rerun', () => {
  const DEFAULT_QUESTION = 'Which should be the default AI assistant?';
  let root: string;
  let home: string;
  let savedHome: string | undefined;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'archon-setup-default-'));
    home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    savedHome = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = home;
  });
  afterEach(async () => {
    mock.restore();
    if (savedHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = savedHome;
    await removeTempTree(root);
  });

  interface Question {
    message: string;
    options: { value: string; hint?: string }[];
    initialValue?: string;
  }

  /**
   * Runs setup, answering the default question with `pick`, or with Enter when it is
   * undefined. `ask` selects the providers in the wizard's question instead of the option.
   * Returns the exit code and every select question shown.
   */
  async function rerun(
    providers: string[],
    { pick, force, ask }: { pick?: string; force?: boolean; ask?: boolean } = {}
  ): Promise<{ code: number; questions: Question[]; defaultQuestion: Question | undefined }> {
    const questions: Question[] = [];
    spyOn(prompts, 'select').mockImplementation((async (question: Question) => {
      questions.push(question);
      const { message } = question;
      if (message === DEFAULT_QUESTION)
        return pick ?? question.initialValue ?? question.options[0].value;
      if (message === 'What would you like to do?') return 'update';
      if (message.startsWith('How do you want to authenticate with Claude')) return 'global';
      if (message.startsWith('Which Pi backend')) return 'xai';
      if (message.startsWith('How do you want Pi to authenticate')) return 'piLogin';
      if (message.startsWith('Default chat model for')) return '__keep__';
      throw new Error(`Unexpected prompt: ${message}`);
    }) as typeof prompts.select);
    spyOn(prompts, 'multiselect').mockImplementation((async (question: { message: string }) =>
      question.message.startsWith('Which AI provider') ? providers : []) as never);
    spyOn(prompts, 'confirm').mockResolvedValue(false);
    spyOn(prompts, 'text').mockResolvedValue('');
    spyOn(prompts, 'note').mockImplementation(() => undefined);
    spyOn(prompts, 'cancel').mockImplementation(() => undefined);
    spyOn(providerAuth, 'detectClaudeExecutablePath').mockReturnValue(null);
    spyOn(platformRegistry, 'getRegisteredPlatformPolicies').mockReturnValue([]);
    const originalCollect = collectAIConfig;
    spyOn(setupAi, 'collectAIConfig').mockImplementation(options =>
      originalCollect(
        options,
        async () => registerInProcessProviders(),
        async () => []
      )
    );
    const code = await setupCommand({
      repoPath: root,
      inheritedEnv: {},
      force,
      ...(ask ? {} : { providers }),
    });
    return {
      code,
      questions,
      defaultQuestion: questions.find(q => q.message === DEFAULT_QUESTION),
    };
  }

  const CODEX_CONFIG =
    'defaultAssistant: codex\nassistants:\n  codex:\n    model: my-codex-model\n';
  const readConfig = (): unknown => Bun.YAML.parse(readFileSync(join(home, 'config.yaml'), 'utf8'));
  const expectDefault = (id: string): void => {
    expect(readConfig()).toMatchObject({ defaultAssistant: id });
    expect(parseDotenv(readFileSync(join(home, '.env'), 'utf8')).DEFAULT_AI_ASSISTANT).toBe(id);
  };
  const chatModelQuestions = (questions: Question[]): string[] =>
    questions.map(q => q.message).filter(m => m.startsWith('Default chat model for'));

  it.each([
    ['--providers', false],
    ['the provider question', true],
  ])('Enter keeps the saved default when only Claude is selected through %s', async (_n, ask) => {
    writeFileSync(join(home, 'config.yaml'), CODEX_CONFIG);

    const { code, questions, defaultQuestion } = await rerun(['claude'], { ask });

    expect(code).toBe(0);
    expectDefault('codex');
    expect(readConfig()).toMatchObject({ assistants: { codex: { model: 'my-codex-model' } } });
    expect(defaultQuestion?.initialValue).toBe('codex');
    expect(defaultQuestion?.options.map(({ value, hint }) => [value, hint])).toEqual([
      ['codex', 'current default'],
      ['claude', undefined],
    ]);
    expect(chatModelQuestions(questions)).toEqual([]);
  });

  it('picking the selected provider changes the default in both files', async () => {
    writeFileSync(join(home, 'config.yaml'), CODEX_CONFIG);
    writeFileSync(join(home, '.env'), 'DEFAULT_AI_ASSISTANT=codex\n');

    const { code, questions } = await rerun(['claude'], { pick: 'claude' });

    expect(code).toBe(0);
    expectDefault('claude');
    expect(chatModelQuestions(questions)).toEqual([
      expect.stringContaining('Default chat model for claude?'),
    ]);
  });

  it.each([
    ['no saved default', undefined],
    ['the same saved default', 'defaultAssistant: claude\n'],
  ])('one selected provider is the default without a question, with %s', async (_n, config) => {
    if (config) writeFileSync(join(home, 'config.yaml'), config);

    const { code, defaultQuestion } = await rerun(['claude']);

    expect(code).toBe(0);
    expectDefault('claude');
    expect(defaultQuestion).toBeUndefined();
  });

  it('offers the config.yaml default when the env file names another one', async () => {
    writeFileSync(join(home, 'config.yaml'), CODEX_CONFIG);
    writeFileSync(join(home, '.env'), 'DEFAULT_AI_ASSISTANT=claude\n');

    const { code, defaultQuestion } = await rerun(['claude']);

    expect(code).toBe(0);
    expect(defaultQuestion?.initialValue).toBe('codex');
    expectDefault('codex');
  });

  it('keeps a default saved only in the env file, also under --force', async () => {
    writeFileSync(join(home, '.env'), 'DEFAULT_AI_ASSISTANT=codex\n');

    expect((await rerun(['claude'], { force: true })).code).toBe(0);

    expectDefault('codex');
  });

  it('offers a saved default that is not among several selected providers', async () => {
    writeFileSync(join(home, 'config.yaml'), CODEX_CONFIG);

    const { code, defaultQuestion } = await rerun(['claude', 'pi']);

    expect(code).toBe(0);
    expect(defaultQuestion?.options.map(o => o.value)).toEqual(['codex', 'claude', 'pi']);
    expectDefault('codex');
    // The Pi model chosen in this run is saved although Pi is not the default.
    expect(readConfig()).toMatchObject({
      assistants: { pi: { model: expect.stringMatching(/^xai\//) } },
    });
  });

  it('stops before the credential questions when config.yaml does not load', async () => {
    const config = 'defaultAssistant: codex\ntiers:\n  bad: 3\n';
    const env = 'CLAUDE_API_KEY=old-key\n';
    writeFileSync(join(home, 'config.yaml'), config);
    writeFileSync(join(home, '.env'), env);

    const { code, questions } = await rerun(['claude']);

    expect(code).toBe(1);
    expect(questions.map(q => q.message)).toEqual(['What would you like to do?']);
    expect(readFileSync(join(home, 'config.yaml'), 'utf8')).toBe(config);
    expect(readFileSync(join(home, '.env'), 'utf8')).toBe(env);
  });
});

describe('setup docs path target', () => {
  it('writes the docs path into the project the skill was installed in', async () => {
    const root = mkdtempSync(join(tmpdir(), 'archon-setup-docs-'));
    const repo = join(root, 'repo');
    const target = join(root, 'target');
    mkdirSync(join(repo, '.archon'), { recursive: true });
    mkdirSync(target);
    const repoConfig = '# untouched\n';
    writeFileSync(join(repo, '.archon', 'config.yaml'), repoConfig);
    const savedEnv = { ...process.env };
    delete process.env.DEFAULT_AI_ASSISTANT;
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    process.env.ARCHON_HOME = join(root, 'archon');
    const selection = spyOn(prompts, 'select').mockImplementation(async options => {
      const chosen =
        options.options.find(option => option.value === 'global') ?? options.options[0];
      if (!chosen) throw new Error(`Unexpected prompt: ${options.message}`);
      return chosen.value;
    });
    const input = spyOn(prompts, 'text').mockImplementation(async options =>
      options.message === 'Project path to install the skill:'
        ? target
        : options.message.startsWith('Where are your project docs?')
          ? 'documentation/'
          : ''
    );
    const confirm = spyOn(prompts, 'confirm').mockImplementation(
      async options => !options.message.startsWith('Run `archon doctor`')
    );
    const detect = spyOn(providerAuth, 'detectClaudeExecutablePath').mockReturnValue(null);
    const info = spyOn(prompts.log, 'info').mockImplementation(() => undefined);
    const originalCollect = collectAIConfig;
    const collect = spyOn(setupAi, 'collectAIConfig').mockImplementation(options =>
      originalCollect(
        options,
        async () => undefined,
        async () => []
      )
    );
    const platforms = spyOn(prompts, 'multiselect').mockResolvedValue([]);
    try {
      expect(await setupCommand({ repoPath: repo, providers: ['claude'] })).toBe(0);
      const written = readFileSync(join(target, '.archon', 'config.yaml'), 'utf8');
      expect(Bun.YAML.parse(written)).toEqual({ docs: { path: 'documentation/' } });
      expect(readFileSync(join(repo, '.archon', 'config.yaml'), 'utf8')).toBe(repoConfig);
    } finally {
      for (const spy of [selection, input, confirm, detect, info, collect, platforms])
        spy.mockRestore();
      for (const key of Object.keys(process.env)) {
        if (!(key in savedEnv)) delete process.env[key];
      }
      Object.assign(process.env, savedEnv);
      await removeTempTree(root);
    }
  });
});

describe('setup with a Pi login over a saved key', () => {
  it('removes the saved backend key only after the user agrees, keeping other values', async () => {
    const root = mkdtempSync(join(tmpdir(), 'archon-setup-pi-login-'));
    const home = join(root, 'home');
    const savedHome = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = home;
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, '.env'), 'XAI_API_KEY=old-key\nCUSTOM_SETTING=keep\n');
    const policies = spyOn(platformRegistry, 'getRegisteredPlatformPolicies').mockReturnValue([]);
    const collect = spyOn(setupAi, 'collectAIConfig').mockResolvedValue({
      claude: false,
      codex: false,
      pi: true,
      piModel: 'xai/grok-4.7',
      piApiKeyEnvVar: 'XAI_API_KEY',
      piLogin: true,
      defaultAssistant: 'pi',
      defaultModel: 'xai/grok-4.7',
    });
    // Setup-mode question first (an env file exists), then the saved-key question.
    // clack's select is generic over its option values, so the stub needs the cast.
    const select = spyOn(prompts, 'select').mockImplementation((async (options: {
      message: string;
    }) => (options.message.includes('XAI_API_KEY') ? 'remove' : 'add')) as typeof prompts.select);
    const platforms = spyOn(prompts, 'multiselect').mockResolvedValue([]);
    const confirm = spyOn(prompts, 'confirm').mockResolvedValue(false);
    const note = spyOn(prompts, 'note').mockImplementation(() => undefined);
    try {
      expect(await setupCommand({ repoPath: root, inheritedEnv: {} })).toBe(0);
      const env = readFileSync(join(home, '.env'), 'utf8');
      expect(parseDotenv(env).XAI_API_KEY).toBeUndefined();
      expect(parseDotenv(env).CUSTOM_SETTING).toBe('keep');
      expect(select).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('XAI_API_KEY is set in') })
      );
      const config = Bun.YAML.parse(readFileSync(join(home, 'config.yaml'), 'utf8'));
      expect(config).toMatchObject({ assistants: { pi: { model: 'xai/grok-4.7' } } });
    } finally {
      for (const spy of [collect, select, platforms, confirm, note, policies]) spy.mockRestore();
      if (savedHome === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = savedHome;
      await removeTempTree(root);
    }
  });
});

describe('setup from the real Pi questions', () => {
  const cancelled = Symbol('cancelled');

  /**
   * Runs setup with the real collectAIConfig and collectPiConfig for Pi, picking xAI and
   * Pi's login. `modelAnswer` answers the saved-model question; every saved-key question
   * is answered with remove. Returns the exit code, every select message shown, every
   * message setup stopped with, and how often the platform question ran. The installer
   * registers Pi, as the binary install does.
   */
  async function runPiLoginSetup(
    home: string,
    repo: string,
    modelAnswer?: 'keep' | 'switch' | typeof cancelled
  ): Promise<{
    code: number;
    messages: string[];
    cancels: string[];
    platformQuestions: number;
  }> {
    const messages: string[] = [];
    const cancels: string[] = [];
    const answers: [(message: string) => boolean, unknown][] = [
      [m => m === 'What would you like to do?', 'add'],
      [m => m === 'Which Pi backend will you use as the default?', 'xai'],
      [m => m.includes('already sets the Pi model'), modelAnswer],
      [m => m.startsWith('How do you want Pi to authenticate'), 'piLogin'],
      [m => m.includes('is set in'), 'remove'],
    ];
    const select = spyOn(prompts, 'select').mockImplementation((async (options: {
      message: string;
    }) => {
      messages.push(options.message);
      const match = answers.find(([matches]) => matches(options.message));
      if (!match || match[1] === undefined)
        throw new Error(`Unexpected prompt: ${options.message}`);
      return match[1];
    }) as typeof prompts.select);
    const isCancel = spyOn(prompts, 'isCancel').mockImplementation(value => value === cancelled);
    const originalCollect = collectAIConfig;
    const collect = spyOn(setupAi, 'collectAIConfig').mockImplementation(options =>
      originalCollect(
        options,
        async () => registerPiProvider(),
        async () => []
      )
    );
    const policies = spyOn(platformRegistry, 'getRegisteredPlatformPolicies').mockReturnValue([]);
    const platforms = spyOn(prompts, 'multiselect').mockResolvedValue([]);
    const confirm = spyOn(prompts, 'confirm').mockResolvedValue(false);
    const note = spyOn(prompts, 'note').mockImplementation(() => undefined);
    const cancel = spyOn(prompts, 'cancel').mockImplementation(message => {
      cancels.push(String(message));
    });
    const savedHome = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = home;
    try {
      const code = await setupCommand({ repoPath: repo, providers: ['pi'], inheritedEnv: {} });
      // Read before the spies are restored: mockRestore clears their calls.
      return {
        code,
        messages,
        cancels,
        platformQuestions: platforms.mock.calls.length,
      };
    } finally {
      for (const spy of [select, isCancel, collect, policies, platforms, confirm, note, cancel])
        spy.mockRestore();
      if (savedHome === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = savedHome;
    }
  }

  let root: string;
  let home: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'archon-setup-pi-flow-'));
    home = join(root, 'home');
    mkdirSync(home, { recursive: true });
  });
  afterEach(async () => {
    await removeTempTree(root);
  });

  it("warns about a saved key after Pi's login is chosen and removes it on agreement", async () => {
    writeFileSync(join(home, '.env'), 'XAI_API_KEY=old-key\nCUSTOM_SETTING=keep\n');

    const { code, messages } = await runPiLoginSetup(home, root);

    expect(code).toBe(0);
    expect(messages).toContain(
      `XAI_API_KEY is set in ${join(home, '.env')}, and Archon uses it instead of Pi's login. What should setup do?`
    );
    const env = parseDotenv(readFileSync(join(home, '.env'), 'utf8'));
    expect(env.XAI_API_KEY).toBeUndefined();
    expect(env.CUSTOM_SETTING).toBe('keep');
  });

  it('checks the key of a kept model for another backend', async () => {
    writeFileSync(join(home, 'config.yaml'), 'assistants:\n  pi:\n    model: openai/gpt-4o\n');
    writeFileSync(join(home, '.env'), 'OPENAI_API_KEY=old-key\nXAI_API_KEY=xai-key\n');

    const { code, messages } = await runPiLoginSetup(home, root, 'keep');

    expect(code).toBe(0);
    expect(messages).toContain('How do you want Pi to authenticate with OpenAI?');
    expect(messages.some(m => m.startsWith('OPENAI_API_KEY is set in'))).toBe(true);
    expect(messages.some(m => m.startsWith('XAI_API_KEY is set in'))).toBe(false);
    const env = parseDotenv(readFileSync(join(home, '.env'), 'utf8'));
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.XAI_API_KEY).toBe('xai-key');
    const config = Bun.YAML.parse(readFileSync(join(home, 'config.yaml'), 'utf8'));
    expect(config).toMatchObject({ assistants: { pi: { model: 'openai/gpt-4o' } } });
  });

  it('stops before writing anything when the model question is cancelled', async () => {
    const configYaml = 'assistants:\n  pi:\n    model: openai/gpt-4o\n';
    const envFile = 'XAI_API_KEY=old-key\n';
    writeFileSync(join(home, 'config.yaml'), configYaml);
    writeFileSync(join(home, '.env'), envFile);

    const { code, messages, platformQuestions } = await runPiLoginSetup(home, root, cancelled);

    expect(code).toBe(0);
    expect(messages.some(m => m.startsWith('How do you want Pi to authenticate'))).toBe(false);
    expect(platformQuestions).toBe(0);
    expect(readFileSync(join(home, 'config.yaml'), 'utf8')).toBe(configYaml);
    expect(readFileSync(join(home, '.env'), 'utf8')).toBe(envFile);
  });

  it('refuses to save the Pi model while config.yaml has an invalid block, writing nothing', async () => {
    const configPath = join(home, 'config.yaml');
    const configYaml =
      '# my settings\nassistants:\n  pi:\n    model: openai/gpt-4o\ntiers:\n  bad: 3\n';
    const envFile = 'XAI_API_KEY=old-key\n';
    writeFileSync(configPath, configYaml);
    writeFileSync(join(home, '.env'), envFile);

    const { code, messages, cancels } = await runPiLoginSetup(home, root);

    expect(code).toBe(1);
    expect(messages).toEqual(['What would you like to do?']);
    expect(cancels.some(m => m.includes(configPath) && m.includes('tiers.bad'))).toBe(true);
    expect(readFileSync(configPath, 'utf8')).toBe(configYaml);
    expect(readFileSync(join(home, '.env'), 'utf8')).toBe(envFile);
  });

  it('refuses an invalid setting of a provider that only the install registers', async () => {
    // Before the install the loader skips settings of an unregistered provider; the write
    // after it would refuse them. Setup must read with the same providers the write sees.
    const registered = getRegisteredProviders();
    clearRegistry();
    const configPath = join(home, 'config.yaml');
    const configYaml = 'assistants:\n  pi:\n    model: openai/gpt-4o\n    interactive: nope\n';
    const envFile = 'XAI_API_KEY=old-key\n';
    writeFileSync(configPath, configYaml);
    writeFileSync(join(home, '.env'), envFile);
    try {
      const { code, messages, cancels } = await runPiLoginSetup(home, root);

      expect(code).toBe(1);
      expect(messages).toEqual(['What would you like to do?']);
      expect(
        cancels.some(m => m.includes(configPath) && m.includes('assistants.pi.interactive'))
      ).toBe(true);
      expect(readFileSync(configPath, 'utf8')).toBe(configYaml);
      expect(readFileSync(join(home, '.env'), 'utf8')).toBe(envFile);
    } finally {
      clearRegistry();
      for (const registration of registered) registerProvider(registration);
    }
  });

  // Setup and `archon ai default pi <model> --scope install` must write the same bytes.
  it.each([
    ['a file that sets neither default', '# my settings\nbotName: Helper # keep me\n', undefined],
    [
      'a CRLF file with Pi already the default',
      '# my settings\r\ndefaultAssistant: pi\r\nassistants:\r\n  pi:\r\n    model: openai/gpt-4o # was\r\n',
      'switch',
    ],
  ] as const)(
    'saves the Pi model as archon ai default does, from %s',
    async (_name, file, answer) => {
      const configPath = join(home, 'config.yaml');
      writeFileSync(configPath, file);
      const { code } = await runPiLoginSetup(home, root, answer);
      expect(code).toBe(0);
      const setupText = readFileSync(configPath, 'utf8');

      const aiHome = join(root, 'ai-home');
      mkdirSync(aiHome);
      writeFileSync(join(aiHome, 'config.yaml'), file);
      const savedHome = process.env.ARCHON_HOME;
      process.env.ARCHON_HOME = aiHome;
      const policies = spyOn(platformRegistry, 'getRegisteredPlatformPolicies').mockReturnValue([]);
      const log = spyOn(console, 'log').mockImplementation(() => undefined);
      try {
        expect(await aiDefaultCommand('pi', 'xai/grok-4.7', 'install')).toBe(0);
      } finally {
        policies.mockRestore();
        log.mockRestore();
        if (savedHome === undefined) delete process.env.ARCHON_HOME;
        else process.env.ARCHON_HOME = savedHome;
      }

      expect(setupText).toContain('# my settings');
      expect(Bun.YAML.parse(setupText)).toMatchObject({
        defaultAssistant: 'pi',
        assistants: { pi: { model: 'xai/grok-4.7' } },
      });
      expect(setupText).toBe(readFileSync(join(aiHome, 'config.yaml'), 'utf8'));
    }
  );
});

describe('setup with a Pi login over a key it cannot remove', () => {
  it('stops before the platform questions when the user backs out, writing nothing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'archon-setup-pi-shell-key-'));
    const home = join(root, 'home');
    const savedHome = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = home;
    const policies = spyOn(platformRegistry, 'getRegisteredPlatformPolicies').mockReturnValue([]);
    const collect = spyOn(setupAi, 'collectAIConfig').mockResolvedValue({
      claude: false,
      codex: false,
      pi: true,
      piModel: 'xai/grok-4.7',
      piApiKeyEnvVar: 'XAI_API_KEY',
      piLogin: true,
      defaultAssistant: 'pi',
    });
    const platforms = spyOn(prompts, 'multiselect').mockResolvedValue([]);
    const confirm = spyOn(prompts, 'confirm').mockResolvedValue(false);
    const note = spyOn(prompts, 'note').mockImplementation(() => undefined);
    try {
      expect(
        await setupCommand({ repoPath: root, inheritedEnv: { XAI_API_KEY: 'shell-key' } })
      ).toBe(0);
      expect(note).toHaveBeenCalledWith(
        expect.stringContaining(
          'Archon will keep using the key set in:\n  - your shell environment'
        ),
        "Pi's login will not be used yet"
      );
      expect(platforms).not.toHaveBeenCalled();
      expect(existsSync(join(home, '.env'))).toBe(false);
    } finally {
      for (const spy of [collect, platforms, confirm, note, policies]) spy.mockRestore();
      if (savedHome === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = savedHome;
      await removeTempTree(root);
    }
  });
});

describe('setup with a Claude credential that another one overrides', () => {
  const TYPED = 'typed-claude-credential';
  const OTHER = 'other-claude-credential';
  const SHELL = 'your shell environment';
  type ClaudeAnswer = 'apiKey' | 'oauthToken' | 'global';
  let root: string;
  let homeFile: string;
  let projectFile: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'archon-setup-claude-key-'));
    homeFile = join(root, 'home', '.env');
    projectFile = join(root, 'repo', '.archon', '.env');
    mkdirSync(join(root, 'home'), { recursive: true });
    mkdirSync(join(root, 'repo', '.archon'), { recursive: true });
  });
  afterEach(async () => {
    await removeTempTree(root);
  });

  /** Runs setup with one Claude answer and returns its warnings about the credential in use. */
  async function runClaudeSetup({
    answer = 'apiKey',
    replaceSaved = true,
    piKey,
    ...options
  }: {
    answer?: ClaudeAnswer;
    scope?: 'home' | 'project';
    force?: boolean;
    inheritedEnv?: NodeJS.ProcessEnv;
    piKey?: string;
    /** The answer to the question whether typed answers replace different saved values. */
    replaceSaved?: boolean;
  } = {}): Promise<string[]> {
    const savedHome = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = join(root, 'home');
    const warning = spyOn(prompts.log, 'warning').mockImplementation(() => undefined);
    const spies = [
      warning,
      spyOn(platformRegistry, 'getRegisteredPlatformPolicies').mockReturnValue([]),
      spyOn(setupAi, 'collectAIConfig').mockResolvedValue({
        claude: true,
        claudeAuthType: answer,
        ...(answer === 'apiKey' ? { claudeApiKey: TYPED } : {}),
        ...(answer === 'oauthToken' ? { claudeOauthToken: TYPED } : {}),
        codex: false,
        pi: piKey !== undefined,
        ...(piKey === undefined ? {} : { piApiKey: piKey, piApiKeyEnvVar: 'ANTHROPIC_API_KEY' }),
        defaultAssistant: undefined,
      }),
      spyOn(prompts, 'select').mockResolvedValue('add'),
      spyOn(prompts, 'multiselect').mockImplementation((async (question: {
        message: string;
        initialValues?: unknown[];
      }) =>
        question.message.includes('already has different values') && replaceSaved
          ? question.initialValues
          : []) as typeof prompts.multiselect),
      spyOn(prompts, 'confirm').mockResolvedValue(false),
      spyOn(prompts, 'note').mockImplementation(() => undefined),
    ];
    try {
      expect(
        await setupCommand({ repoPath: join(root, 'repo'), inheritedEnv: {}, ...options })
      ).toBe(0);
      return warning.mock.calls
        .map(([message]) => message)
        .filter(message => message.startsWith('Claude will '));
    } finally {
      for (const spy of spies) spy.mockRestore();
      if (savedHome === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = savedHome;
    }
  }

  /** One warning that opens with `headline` and lists exactly `inTheWay`, key by key. */
  function expectWarning(
    warnings: string[],
    headline: string,
    inTheWay: Record<string, string[]>
  ): void {
    expect(warnings).toHaveLength(1);
    const [warning = ''] = warnings;
    expect(warning).toStartWith(headline);
    const listed: Record<string, string[]> = {};
    let places: string[] = [];
    for (const line of warning.split('\n')) {
      if (line.startsWith('  - ')) places.push(line.slice(4));
      else if (line.endsWith(' in:')) listed[line.split(' ')[0] ?? ''] = places = [];
    }
    expect(listed).toEqual(inTheWay);
    expect(warning).toContain('remove each key above from every place listed');
    expect(warning).not.toContain(TYPED);
    expect(warning).not.toContain(OTHER);
  }

  function expectAnthropicKeyWarning(warnings: string[], places: string[]): void {
    expectWarning(
      warnings,
      'Claude will use ANTHROPIC_API_KEY, not the Claude API key you entered.',
      { ANTHROPIC_API_KEY: places }
    );
    expect(warnings[0]).toContain('Or set ANTHROPIC_API_KEY to the key you entered');
  }

  it('names a different saved ANTHROPIC_API_KEY as the key Claude will use, and keeps it', async () => {
    writeFileSync(homeFile, `CLAUDE_API_KEY=expired\nANTHROPIC_API_KEY=${OTHER}\n`);
    expectAnthropicKeyWarning(await runClaudeSetup(), [homeFile]);
    expect(parseDotenv(readFileSync(homeFile, 'utf8'))).toMatchObject({
      CLAUDE_API_KEY: TYPED,
      ANTHROPIC_API_KEY: OTHER,
    });
  });

  it('warns when the same run is given a different Anthropic key for Pi', async () => {
    expectAnthropicKeyWarning(await runClaudeSetup({ piKey: OTHER }), [homeFile]);
    expect(parseDotenv(readFileSync(homeFile, 'utf8'))).toMatchObject({
      CLAUDE_API_KEY: TYPED,
      ANTHROPIC_API_KEY: OTHER,
    });
  });

  it.each(['home', 'project'] as const)(
    "warns about a key in the other scope's file, writing the %s file",
    async scope => {
      const otherFile = scope === 'home' ? projectFile : homeFile;
      writeFileSync(otherFile, `ANTHROPIC_API_KEY=${OTHER}\n`);
      expectAnthropicKeyWarning(await runClaudeSetup({ scope }), [otherFile]);
    }
  );

  it('warns about an inherited key, listing every place that sets one', async () => {
    const inheritedEnv = { ANTHROPIC_API_KEY: OTHER };
    expectAnthropicKeyWarning(await runClaudeSetup({ inheritedEnv }), ['your shell environment']);
    writeFileSync(homeFile, `ANTHROPIC_API_KEY=${OTHER}\n`);
    expectAnthropicKeyWarning(await runClaudeSetup({ inheritedEnv }), [
      'your shell environment',
      homeFile,
    ]);
  });

  const API_KEY = 'the Claude API key you entered';
  const OAUTH_TOKEN = 'the Claude OAuth token you entered';
  const LOGIN = 'your `claude /login` session';
  it.each<{
    name: string;
    answer: ClaudeAnswer;
    scope?: 'home' | 'project';
    shell?: Record<string, string>;
    /** Content of the env file of the scope setup is not writing. */
    otherFile?: string;
    headline: string;
    inTheWay: Record<string, ('shell' | 'otherFile')[]>;
  }>([
    {
      name: 'an API key under an OAuth token in the shell',
      answer: 'apiKey',
      shell: { CLAUDE_CODE_OAUTH_TOKEN: OTHER },
      headline: `Claude will use CLAUDE_CODE_OAUTH_TOKEN, not ${API_KEY}.`,
      inTheWay: { CLAUDE_CODE_OAUTH_TOKEN: ['shell'] },
    },
    {
      name: "an API key under an OAuth token in the project's file",
      answer: 'apiKey',
      otherFile: `CLAUDE_CODE_OAUTH_TOKEN=${OTHER}\n`,
      headline: `Claude will use CLAUDE_CODE_OAUTH_TOKEN, not ${API_KEY}.`,
      inTheWay: { CLAUDE_CODE_OAUTH_TOKEN: ['otherFile'] },
    },
    {
      name: "a project's API key under an OAuth token in the home file",
      answer: 'apiKey',
      scope: 'project',
      otherFile: `CLAUDE_CODE_OAUTH_TOKEN=${OTHER}\n`,
      headline: `Claude will use CLAUDE_CODE_OAUTH_TOKEN, not ${API_KEY}.`,
      inTheWay: { CLAUDE_CODE_OAUTH_TOKEN: ['otherFile'] },
    },
    {
      name: 'an API key under both an OAuth token and ANTHROPIC_API_KEY in the shell',
      answer: 'apiKey',
      shell: { CLAUDE_CODE_OAUTH_TOKEN: OTHER, ANTHROPIC_API_KEY: OTHER },
      headline: `Claude will use ANTHROPIC_API_KEY, not ${API_KEY}.`,
      inTheWay: { ANTHROPIC_API_KEY: ['shell'], CLAUDE_CODE_OAUTH_TOKEN: ['shell'] },
    },
    {
      name: "an API key under a different one in the project's file",
      answer: 'apiKey',
      otherFile: `CLAUDE_API_KEY=${OTHER}\n`,
      headline: `Claude will use a different CLAUDE_API_KEY, not ${API_KEY}.`,
      inTheWay: { CLAUDE_API_KEY: ['otherFile'] },
    },
    {
      name: "an OAuth token under a different one in the project's file",
      answer: 'oauthToken',
      otherFile: `CLAUDE_CODE_OAUTH_TOKEN=${OTHER}\n`,
      headline: `Claude will use a different CLAUDE_CODE_OAUTH_TOKEN, not ${OAUTH_TOKEN}.`,
      inTheWay: { CLAUDE_CODE_OAUTH_TOKEN: ['otherFile'] },
    },
    {
      name: "a login under an API key in the project's file",
      answer: 'global',
      otherFile: `CLAUDE_API_KEY=${OTHER}\n`,
      headline: `Claude will use CLAUDE_API_KEY, not ${LOGIN}.`,
      inTheWay: { CLAUDE_API_KEY: ['otherFile'] },
    },
    {
      name: 'a login under an OAuth token in the shell',
      answer: 'global',
      shell: { CLAUDE_CODE_OAUTH_TOKEN: OTHER },
      headline: `Claude will use CLAUDE_CODE_OAUTH_TOKEN, not ${LOGIN}.`,
      inTheWay: { CLAUDE_CODE_OAUTH_TOKEN: ['shell'] },
    },
    {
      name: "a project's login under an API key in the home file",
      answer: 'global',
      scope: 'project',
      otherFile: `CLAUDE_API_KEY=${OTHER}\n`,
      headline: `Claude will use CLAUDE_API_KEY, not ${LOGIN}.`,
      inTheWay: { CLAUDE_API_KEY: ['otherFile'] },
    },
    {
      name: 'an OAuth token under ANTHROPIC_API_KEY',
      answer: 'oauthToken',
      shell: { ANTHROPIC_API_KEY: OTHER },
      headline: `Claude will use ANTHROPIC_API_KEY, not ${OAUTH_TOKEN}.`,
      inTheWay: { ANTHROPIC_API_KEY: ['shell'] },
    },
    {
      name: "an API key blanked by the project's file",
      answer: 'apiKey',
      otherFile: 'CLAUDE_API_KEY=\n',
      headline: `Claude will not use ${API_KEY}.`,
      inTheWay: { CLAUDE_API_KEY: ['otherFile'] },
    },
  ])(
    'warns about $name',
    async ({ answer, scope = 'home', shell = {}, otherFile, headline, inTheWay }) => {
      const otherPath = scope === 'home' ? projectFile : homeFile;
      if (otherFile !== undefined) writeFileSync(otherPath, otherFile);
      const warnings = await runClaudeSetup({ answer, scope, inheritedEnv: shell });
      expectWarning(
        warnings,
        headline,
        Object.fromEntries(
          Object.entries(inTheWay).map(([key, places]) => [
            key,
            places.map(place => (place === 'shell' ? SHELL : otherPath)),
          ])
        )
      );
      if (otherFile === undefined) return;
      expect(readFileSync(otherPath, 'utf8')).toBe(otherFile);
      expect(warnings[0]?.includes(`${projectFile} applies only in that project.`)).toBe(
        scope === 'home'
      );
    }
  );

  it.each<{ name: string; project?: string; options: Parameters<typeof runClaudeSetup>[0] }>([
    {
      name: "the project's file holds the same OAuth token",
      project: `CLAUDE_CODE_OAUTH_TOKEN=${TYPED}\n`,
      options: { answer: 'oauthToken' },
    },
    {
      name: 'ANTHROPIC_API_KEY holds the typed key beside an OAuth token',
      options: { inheritedEnv: { ANTHROPIC_API_KEY: TYPED, CLAUDE_CODE_OAUTH_TOKEN: OTHER } },
    },
    {
      name: 'the home file it writes overrides a different key in the shell',
      options: { inheritedEnv: { CLAUDE_API_KEY: OTHER } },
    },
    { name: 'a login has no credential beside it', options: { answer: 'global' } },
  ])('says nothing when $name', async ({ project, options }) => {
    if (project !== undefined) writeFileSync(projectFile, project);
    expect(await runClaudeSetup(options)).toEqual([]);
  });

  it.each(['apiKey', 'global'] as const)(
    'says nothing when the operator keeps a saved OAuth token over the %s answer',
    async answer => {
      writeFileSync(homeFile, `CLAUDE_CODE_OAUTH_TOKEN=${OTHER}\n`);
      expect(await runClaudeSetup({ answer, replaceSaved: false })).toEqual([]);
      expect(parseDotenv(readFileSync(homeFile, 'utf8')).CLAUDE_CODE_OAUTH_TOKEN).toBe(OTHER);
    }
  );

  it.each([
    ['holds the same key', `ANTHROPIC_API_KEY=${TYPED}\n`, {}],
    ['is not set', 'CUSTOM_SETTING=keep\n', {}],
    ['is blank', 'ANTHROPIC_API_KEY=\n', {}],
    ['is dropped by --force', `ANTHROPIC_API_KEY=${OTHER}\n`, { force: true }],
    [
      'stands beside a saved Claude key the operator keeps',
      `CLAUDE_API_KEY=saved\nANTHROPIC_API_KEY=${OTHER}\n`,
      { replaceSaved: false },
    ],
  ])('says nothing when ANTHROPIC_API_KEY %s', async (_case, saved, options) => {
    writeFileSync(homeFile, saved);
    expect(await runClaudeSetup(options)).toEqual([]);
  });
});

describe('setup model preferences', () => {
  it('persists the Pi model before writing the default assistant and chat model', async () => {
    const root = mkdtempSync(join(tmpdir(), 'archon-setup-models-'));
    const savedHome = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = join(root, 'home');
    const policies = spyOn(platformRegistry, 'getRegisteredPlatformPolicies').mockReturnValue([]);
    const collect = spyOn(setupAi, 'collectAIConfig').mockResolvedValue({
      claude: true,
      claudeAuthType: 'global',
      codex: false,
      pi: true,
      piModel: 'anthropic/claude-haiku-4-5',
      defaultAssistant: 'claude',
      defaultModel: 'sonnet',
    });
    const platforms = spyOn(prompts, 'multiselect').mockResolvedValue([]);
    const confirm = spyOn(prompts, 'confirm').mockResolvedValue(false);
    const note = spyOn(prompts, 'note').mockImplementation(() => undefined);
    try {
      expect(await setupCommand({ repoPath: root, inheritedEnv: {} })).toBe(0);
      const config = Bun.YAML.parse(readFileSync(join(root, 'home', 'config.yaml'), 'utf8'));
      expect(config).toMatchObject({
        defaultAssistant: 'claude',
        assistants: {
          pi: { model: 'anthropic/claude-haiku-4-5' },
          claude: { model: 'sonnet' },
        },
      });
      expect(note).toHaveBeenCalledWith(
        expect.stringContaining('AI: Claude, Pi'),
        'Configuration Complete'
      );
    } finally {
      for (const spy of [collect, platforms, confirm, note, policies]) spy.mockRestore();
      if (savedHome === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = savedHome;
      await removeTempTree(root);
    }
  });
});

describe('setup skill install', () => {
  it('the summary lists the directories the installer wrote the skill into', async () => {
    const root = mkdtempSync(join(tmpdir(), 'archon-setup-skill-'));
    const project = join(root, 'project');
    mkdirSync(project);
    const savedHome = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = join(root, 'home');
    const policies = spyOn(platformRegistry, 'getRegisteredPlatformPolicies').mockReturnValue([]);
    const collect = spyOn(setupAi, 'collectAIConfig').mockResolvedValue({
      claude: true,
      claudeAuthType: 'global',
      codex: false,
      pi: false,
      defaultAssistant: 'claude',
    });
    const platforms = spyOn(prompts, 'multiselect').mockResolvedValue([]);
    const confirm = spyOn(prompts, 'confirm').mockImplementation(async options =>
      options.message.startsWith('Install the Archon skill')
    );
    const input = spyOn(prompts, 'text').mockResolvedValue(project);
    const note = spyOn(prompts, 'note').mockImplementation(() => undefined);
    try {
      expect(await setupCommand({ repoPath: root, inheritedEnv: {} })).toBe(0);
      const dirs = [
        join(project, '.agents', 'skills', 'archon-cli'),
        join(project, '.claude', 'skills', 'archon-cli'),
      ];
      for (const dir of dirs) expect(existsSync(join(dir, 'SKILL.md'))).toBe(true);
      expect(note).toHaveBeenCalledWith(
        expect.stringContaining(`Archon skill installed:\n${dirs.map(d => `  ${d}`).join('\n')}\n`),
        'Configuration Complete'
      );
    } finally {
      for (const spy of [collect, platforms, confirm, input, note, policies]) spy.mockRestore();
      if (savedHome === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = savedHome;
      await removeTempTree(root);
    }
  });
});
