import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { existsSync, readFileSync, mkdtempSync, writeFileSync } from 'fs';
import { join } from 'path';
import { parse } from 'yaml';
import { tmpdir } from 'os';
import * as prompts from '@clack/prompts';
import { InvalidConfigError } from '@archon/core/config';
import { removeTempTree } from '@archon/paths/test-utils';
import { listPiModels, PiProvider } from '@archon/providers/community/pi';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import {
  collectPiConfig,
  detectClaudeExecutablePath,
  PI_BACKENDS,
  PI_DEFAULT_MODELS,
  piBackendEnvVar,
  writeHomePiModelConfig,
} from './setup-provider-auth';
import * as providerAuth from './setup-provider-auth';
import { SetupExit } from './setup-shared';

describe('detectClaudeExecutablePath probe order', () => {
  // Use spies on the exported probe wrappers so each tier can be controlled
  // independently without touching the real filesystem or shell.
  let fileExistsSpy: ReturnType<typeof spyOn>;
  let npmRootSpy: ReturnType<typeof spyOn>;
  let whichSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    fileExistsSpy = spyOn(providerAuth, 'probeFileExists').mockReturnValue(false);
    npmRootSpy = spyOn(providerAuth, 'probeNpmRoot').mockReturnValue(null);
    whichSpy = spyOn(providerAuth, 'probeWhichClaude').mockReturnValue(null);
  });

  afterEach(() => {
    fileExistsSpy.mockRestore();
    npmRootSpy.mockRestore();
    whichSpy.mockRestore();
  });

  it('returns the native installer path when present (tier 1 wins)', () => {
    // Native path exists; subsequent probes must not be called.
    fileExistsSpy.mockImplementation(
      (p: string) => p.includes('.local/bin/claude') || p.includes('.local\\bin\\claude')
    );
    const result = detectClaudeExecutablePath();
    expect(result).toBeTruthy();
    expect(result).toMatch(/\.local[\\/]bin[\\/]claude/);
    // Tier 2 / 3 must not have been consulted.
    expect(npmRootSpy).not.toHaveBeenCalled();
    expect(whichSpy).not.toHaveBeenCalled();
  });

  it('falls through to npm cli.js when native is missing (tier 2 wins)', () => {
    // Use path.join so the expected result matches whatever separator the
    // production code produces on the current platform (backslash on Windows,
    // forward slash elsewhere).
    const npmRoot = join('fake', 'npm', 'root');
    const expectedCliJs = join(npmRoot, '@anthropic-ai', 'claude-code', 'cli.js');
    npmRootSpy.mockReturnValue(npmRoot);
    fileExistsSpy.mockImplementation((p: string) => p === expectedCliJs);
    const result = detectClaudeExecutablePath();
    expect(result).toBe(expectedCliJs);
    // Tier 3 must not have been consulted.
    expect(whichSpy).not.toHaveBeenCalled();
  });

  it('falls through to which/where when native and npm probes both miss (tier 3 wins)', () => {
    npmRootSpy.mockReturnValue('/fake/npm/root');
    // Native miss, npm cli.js miss, but `which claude` returns a path that exists.
    whichSpy.mockReturnValue('/opt/homebrew/bin/claude');
    fileExistsSpy.mockImplementation((p: string) => p === '/opt/homebrew/bin/claude');
    const result = detectClaudeExecutablePath();
    expect(result).toBe('/opt/homebrew/bin/claude');
  });

  it('returns null when every probe misses', () => {
    // All defaults already return false/null; nothing to override.
    expect(detectClaudeExecutablePath()).toBeNull();
  });

  it('does not return a which-resolved path that fails the existsSync check', () => {
    // `which` returns a path string but the file is not actually present
    // (stale PATH entry, dangling symlink, etc.) — must not be returned.
    npmRootSpy.mockReturnValue('/fake/npm/root');
    whichSpy.mockReturnValue('/stale/path/claude');
    fileExistsSpy.mockReturnValue(false);
    expect(detectClaudeExecutablePath()).toBeNull();
  });

  it('skips npm tier when probeNpmRoot returns null (e.g. npm not installed)', () => {
    // npm probe fails; tier 3 must still run.
    whichSpy.mockReturnValue('/usr/local/bin/claude');
    fileExistsSpy.mockImplementation((p: string) => p === '/usr/local/bin/claude');
    const result = detectClaudeExecutablePath();
    expect(result).toBe('/usr/local/bin/claude');
    expect(npmRootSpy).toHaveBeenCalled();
  });
});

describe('writeHomePiModelConfig', () => {
  let tmpDir: string;
  let originalHome: string | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'archon-pi-config-'));
    originalHome = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = tmpDir;
  });

  afterEach(async () => {
    await removeTempTree(tmpDir);
    if (originalHome !== undefined) {
      process.env.ARCHON_HOME = originalHome;
    } else {
      delete process.env.ARCHON_HOME;
    }
  });

  const configPath = (): string => join(tmpDir, 'config.yaml');
  const piModel = (): unknown => parse(readFileSync(configPath(), 'utf-8'))?.assistants?.pi?.model;
  const spies: { mockRestore(): void }[] = [];
  // Any select rejects unless a test answers it, so an unexpected prompt fails the test.
  function answer(...choices: string[]): ReturnType<typeof spyOn> {
    const select = spyOn(prompts, 'select').mockRejectedValue(new Error('unexpected select'));
    for (const choice of choices) select.mockResolvedValueOnce(choice);
    spies.push(select);
    return select;
  }
  beforeEach(() => answer());
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  it('writes the model when config.yaml does not exist yet', async () => {
    await writeHomePiModelConfig('openai/gpt-4o');
    expect(existsSync(configPath())).toBe(true);
    expect(piModel()).toBe('openai/gpt-4o');
  });

  it('writes the model when config.yaml has only comments', async () => {
    writeFileSync(configPath(), '# Archon\n# assistants:\n#   claude: x\n');
    await writeHomePiModelConfig('anthropic/claude-haiku-4-5');
    const content = readFileSync(configPath(), 'utf-8');
    expect(content).toContain('# assistants:');
    expect(piModel()).toBe('anthropic/claude-haiku-4-5');
  });

  it('adds Pi to an assistants block that has no Pi entry, keeping the rest', async () => {
    writeFileSync(
      configPath(),
      '# top\nbotName: Bot\nassistants:\n  claude:\n    model: sonnet # keep me\n'
    );
    await writeHomePiModelConfig('xai/grok-4.7');
    const content = readFileSync(configPath(), 'utf-8');
    expect(content).toContain('# top');
    expect(content).toContain('model: sonnet # keep me');
    expect(parse(content)).toEqual({
      botName: 'Bot',
      assistants: { claude: { model: 'sonnet' }, pi: { model: 'xai/grok-4.7' } },
    });
  });

  it('replaces a different Pi model without asking again, keeping its other settings', async () => {
    // collectPiConfig already asked; the default answer() rejects any select here.
    const original =
      '# install defaults\nworkflows: invalid\n\nassistants:\n  pi:\n    model: old # chosen model\n    enableExtensions: false\n';
    writeFileSync(configPath(), original);
    await writeHomePiModelConfig('xai/grok-4.7');
    const content = readFileSync(configPath(), 'utf-8');
    expect(content).toBe(original.replace('model: old', 'model: xai/grok-4.7'));
    expect(Bun.YAML.parse(content)).toEqual({
      workflows: 'invalid',
      assistants: { pi: { model: 'xai/grok-4.7', enableExtensions: false } },
    });
  });

  it.each(['concurrency:\n  maxConversations: wrong\n', 'concurrency:\n  runs: 0\n'])(
    'saves the model when a concurrency setting it does not affect is invalid: %j',
    async original => {
      writeFileSync(configPath(), original);
      await writeHomePiModelConfig('xai/grok-4.7');
      expect(piModel()).toBe('xai/grok-4.7');
    }
  );

  it.each(['assistants: null\n', 'assistants:\n  pi: null\n'])(
    'creates a mapping for null defaults in %j',
    async original => {
      writeFileSync(configPath(), original);
      await writeHomePiModelConfig('xai/grok-4.7');
      expect(Bun.YAML.parse(readFileSync(configPath(), 'utf-8'))).toEqual({
        assistants: { pi: { model: 'xai/grok-4.7' } },
      });
    }
  );

  it.each([
    'nope\n',
    '[]\n',
    'assistants: nope\n',
    'assistants: []\n',
    'assistants:\n  pi: nope\n',
    'assistants:\n  pi: []\n',
  ])('leaves non-mapping defaults in %j untouched with a manual note', async original => {
    const manualNote = spyOn(prompts, 'note').mockImplementation(() => {});
    spies.push(manualNote);
    writeFileSync(configPath(), original);
    await writeHomePiModelConfig('xai/grok-4.7');
    expect(readFileSync(configPath())).toEqual(Buffer.from(original));
    expect(manualNote).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the issue #6269 merge key', 'base: &b\n  pi:\n    maxConcurrent: 2\nassistants:\n  <<: *b\n'],
    ['a shared anchor', 'assistants:\n  pi: &pi\n    model: old\nother: *pi\n'],
  ])('refuses a model write through %s that changes other settings', async (_label, original) => {
    const manualNote = spyOn(prompts, 'note').mockImplementation(() => {});
    const warning = spyOn(prompts.log, 'warning').mockImplementation(() => {});
    spies.push(manualNote, warning);
    writeFileSync(configPath(), original);
    await writeHomePiModelConfig('xai/grok-4.7');
    expect(readFileSync(configPath())).toEqual(Buffer.from(original));
    expect(manualNote).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledTimes(1);
    // Following the note must not drop the settings the mapping inherits.
    const message = manualNote.mock.calls[0][0] as string;
    expect(message).toContain('inside the existing assistants.pi mapping');
    expect(message).toContain('including inherited ones such as maxConcurrent');
    expect(message).toContain('Do not paste a new assistants.pi block');
    expect(message).toContain('do not add a second mapping that shadows the existing one');
  });

  it.each(['vendor/"weird-model"', 'vendor/back\\slash'])(
    'notes YAML that parses back to %j when the write is refused',
    async model => {
      const manualNote = spyOn(prompts, 'note').mockImplementation(() => {});
      const warning = spyOn(prompts.log, 'warning').mockImplementation(() => {});
      spies.push(manualNote, warning);
      const original = 'base: &b\n  pi:\n    maxConcurrent: 2\nassistants:\n  <<: *b\n';
      writeFileSync(configPath(), original);
      await writeHomePiModelConfig(model);
      expect(readFileSync(configPath())).toEqual(Buffer.from(original));
      const message = manualNote.mock.calls[0][0] as string;
      expect(parse(message.slice(message.indexOf('\n\n') + 2))).toEqual({ model });
    }
  );

  it('does not ask when the Pi model already matches', async () => {
    writeFileSync(configPath(), 'assistants:\n  pi:\n    model: xai/grok-4.7\n');
    await writeHomePiModelConfig('xai/grok-4.7');
    expect(piModel()).toBe('xai/grok-4.7');
  });

  it('edits a flow-style config written by `archon ai tier set`', async () => {
    writeFileSync(configPath(), '{defaultAssistant: pi,tiers: {large: {provider: pi,model: x/y}}}');
    await writeHomePiModelConfig('xai/grok-4.7');
    expect(parse(readFileSync(configPath(), 'utf-8'))).toEqual({
      defaultAssistant: 'pi',
      tiers: { large: { provider: 'pi', model: 'x/y' } },
      assistants: { pi: { model: 'xai/grok-4.7' } },
    });
  });

  it.each([
    ['an unclosed sequence', 'assistants: [unclosed\n'],
    ['an unresolved alias', 'unrelated: *missing\n'],
  ])('leaves a config.yaml with %s untouched', async (_label, broken) => {
    const manualNote = spyOn(prompts, 'note').mockImplementation(() => {});
    spies.push(manualNote);
    writeFileSync(configPath(), broken);
    await expect(writeHomePiModelConfig('xai/grok-4.7')).resolves.toBeUndefined();
    expect(readFileSync(configPath(), 'utf-8')).toBe(broken);
    expect(manualNote).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['concurrency:\n  providers:\n    claude: 0\n', 'concurrency.providers.claude'],
    ['assistants:\n  pi:\n    maxConcurrent: 0\n', 'assistants.pi.maxConcurrent'],
  ])('refuses an invalid provider cap without writing: %j', async (badCap, field) => {
    writeFileSync(configPath(), badCap);
    const write = writeHomePiModelConfig('xai/grok-4.7');
    await expect(write).rejects.toBeInstanceOf(InvalidConfigError);
    await expect(write).rejects.toThrow(field);
    expect(readFileSync(configPath(), 'utf-8')).toBe(badCap);
  });

  it('refuses a zero cap inherited through a YAML merge key, leaving the file as it was', async () => {
    const inherited = 'base: &b\n  providers:\n    claude: 0\nconcurrency:\n  <<: *b\n';
    writeFileSync(configPath(), inherited);
    const write = writeHomePiModelConfig('xai/grok-4.7');
    await expect(write).rejects.toBeInstanceOf(InvalidConfigError);
    await expect(write).rejects.toThrow(/concurrency\.providers\.claude/);
    expect(readFileSync(configPath(), 'utf-8')).toBe(inherited);
  });

  it('saves over a valid cap inherited through a YAML merge key', async () => {
    registerBuiltinProviders(); // the cap check needs `claude` registered, as the CLI does
    writeFileSync(configPath(), 'caps: &c\n  claude: 4\nconcurrency:\n  providers:\n    <<: *c\n');
    await writeHomePiModelConfig('xai/grok-4.7');
    expect(Bun.YAML.parse(readFileSync(configPath(), 'utf-8'))).toEqual({
      caps: { claude: 4 },
      concurrency: { providers: { claude: 4 } },
      assistants: { pi: { model: 'xai/grok-4.7' } },
    });
  });

  it('keeps a model name with double quotes intact', async () => {
    await writeHomePiModelConfig('vendor/"weird-model"');
    expect(piModel()).toBe('vendor/"weird-model"');
  });
});

describe('Pi backend key variables', () => {
  it("saves a default model from Pi's built-in catalog for every backend", async () => {
    // An empty Pi directory, so only the built-in catalog counts, not a user's models.json.
    // listPiModels caches for the process, so this must stay its first caller in the group.
    const piDir = mkdtempSync(join(tmpdir(), 'archon-setup-pi-catalog-'));
    const savedDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = piDir;
    try {
      const catalog = new Set(
        (await listPiModels(new AbortController().signal)).map(model => model.ref)
      );
      // listPiModels returns [] on failure; an empty catalog would pass every check below.
      expect(catalog.size).toBeGreaterThan(0);
      const missing = PI_BACKENDS.map(backend => PI_DEFAULT_MODELS[backend.id]).filter(
        model => !catalog.has(model ?? '')
      );
      expect(missing).toEqual([]);
    } finally {
      if (savedDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = savedDir;
      await removeTempTree(piDir);
    }
  });

  it('has a key variable from Pi for every backend setup offers', () => {
    for (const backend of PI_BACKENDS) expect(() => piBackendEnvVar(backend.id)).not.toThrow();
    expect(piBackendEnvVar('huggingface')).toBe('HF_TOKEN');
  });

  it('asks for HF_TOKEN when the backend is Hugging Face', async () => {
    const select = spyOn(prompts, 'select')
      .mockRejectedValue(new Error('unexpected select'))
      .mockResolvedValueOnce('huggingface')
      .mockResolvedValueOnce('apiKey');
    const password = spyOn(prompts, 'password').mockResolvedValue('hf-key');
    try {
      expect(await collectPiConfig()).toMatchObject({ apiKey: 'hf-key', apiKeyEnvVar: 'HF_TOKEN' });
    } finally {
      select.mockRestore();
      password.mockRestore();
    }
  });
});

describe('collectPiConfig', () => {
  const spies: { mockRestore(): void }[] = [];
  let home: string;
  let savedHome: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'archon-collect-pi-'));
    savedHome = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = home;
  });

  afterEach(async () => {
    if (savedHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = savedHome;
    await removeTempTree(home);
  });

  const saveModel = (model: string): void =>
    writeFileSync(join(home, 'config.yaml'), `assistants:\n  pi:\n    model: ${model}\n`);

  // Answers each select in order; any further select rejects.
  function answerAll(...choices: unknown[]): ReturnType<typeof spyOn> {
    const select = spyOn(prompts, 'select').mockRejectedValue(new Error('unexpected select'));
    for (const choice of choices) select.mockResolvedValueOnce(choice);
    spies.push(select);
    return select;
  }

  it('checks the credential for the backend of a kept model, not the backend just picked', async () => {
    saveModel('openai/gpt-4o');
    const select = answerAll('xai', 'keep', 'piLogin');

    expect(await collectPiConfig()).toEqual({
      model: 'openai/gpt-4o',
      apiKeyEnvVar: 'OPENAI_API_KEY',
      apiKeyEnvVars: ['OPENAI_API_KEY'],
      piLogin: true,
    });
    const modelQuestion = select.mock.calls[1]?.[0] as {
      initialValue: string;
      options: { value: string; hint?: string }[];
    };
    expect(modelQuestion.initialValue).toBe('switch');
    expect(modelQuestion.options.find(o => o.value === 'keep')?.hint).toContain('openai');
    expect(select.mock.calls[2]?.[0]).toMatchObject({
      message: 'How do you want Pi to authenticate with OpenAI?',
    });
  });

  it('switches to the picked backend and checks its key when the user switches', async () => {
    saveModel('openai/gpt-4o');
    answerAll('xai', 'switch', 'piLogin');

    expect(await collectPiConfig()).toEqual({
      model: 'xai/grok-4.7',
      apiKeyEnvVar: 'XAI_API_KEY',
      apiKeyEnvVars: ['XAI_API_KEY'],
      piLogin: true,
    });
  });

  it('defaults to keeping a saved model for the same backend', async () => {
    saveModel('xai/grok-4.5');
    const select = answerAll('xai', 'keep', 'piLogin');

    expect(await collectPiConfig()).toMatchObject({ model: 'xai/grok-4.5' });
    expect(select.mock.calls[1]?.[0]).toMatchObject({ initialValue: 'keep' });
  });

  it('does not ask about the model when the saved one matches', async () => {
    saveModel('xai/grok-4.7');
    answerAll('xai', 'piLogin');

    expect(await collectPiConfig()).toMatchObject({ model: 'xai/grok-4.7', piLogin: true });
  });

  it('stops setup when the model question is cancelled', async () => {
    saveModel('openai/gpt-4o');
    const cancelled = Symbol('cancelled');
    answerAll('xai', cancelled);
    spies.push(spyOn(prompts, 'isCancel').mockImplementation(value => value === cancelled));
    spies.push(spyOn(prompts, 'cancel').mockImplementation(() => undefined));

    await expect(collectPiConfig()).rejects.toBeInstanceOf(SetupExit);
  });

  it('still asks before replacing a saved model when another config block fails validation', async () => {
    // loadGlobalConfig refuses `tiers.bad`; the saved model must still get the question.
    writeFileSync(
      join(home, 'config.yaml'),
      'assistants:\n  pi:\n    model: openai/gpt-4o\ntiers:\n  bad: 3\n'
    );
    const warning = spyOn(prompts.log, 'warning').mockImplementation(() => undefined);
    spies.push(warning);
    spies.push(spyOn(prompts, 'password').mockResolvedValue(''));
    const select = answerAll('xai', 'keep', 'piLogin');

    expect(await collectPiConfig()).toEqual({
      model: 'openai/gpt-4o',
      apiKeyEnvVar: 'OPENAI_API_KEY',
      apiKeyEnvVars: ['OPENAI_API_KEY'],
      piLogin: true,
    });
    expect(select.mock.calls[1]?.[0]).toMatchObject({
      message: expect.stringContaining('already sets the Pi model to openai/gpt-4o'),
    });
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('tiers.bad'));
  });

  it('skips the credential question when the kept model has no key variable', async () => {
    saveModel('amazon-bedrock/anthropic.claude-sonnet-4');
    answerAll('xai', 'keep');
    const password = spyOn(prompts, 'password').mockResolvedValue('');
    spies.push(password);
    const info = spyOn(prompts.log, 'info').mockImplementation(() => undefined);
    spies.push(info);

    expect(await collectPiConfig()).toEqual({
      model: 'amazon-bedrock/anthropic.claude-sonnet-4',
      piLogin: false,
      // No key variable, so there is no name for the credential check to look for.
      apiKeyEnvVars: [],
    });
    expect(password).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith(
      expect.stringContaining('Pi has no API key variable for amazon-bedrock')
    );
  });

  // Answers the backend question with xAI, then the auth question with `auth`.
  // Any further select rejects, so a new question fails the test instead of
  // opening a real prompt.
  function answer(auth: 'piLogin' | 'apiKey'): void {
    spies.push(
      spyOn(prompts, 'select')
        .mockRejectedValue(new Error('unexpected select'))
        .mockResolvedValueOnce('xai')
        .mockResolvedValueOnce(auth)
    );
  }

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  it('skips the key prompt and writes no key when Pi already has a login', async () => {
    answer('piLogin');
    // Resolves instead of opening a real prompt, so a regression fails fast.
    const password = spyOn(prompts, 'password').mockResolvedValue('');
    spies.push(password);

    expect(await collectPiConfig()).toEqual({
      model: 'xai/grok-4.7',
      apiKeyEnvVar: 'XAI_API_KEY',
      apiKeyEnvVars: ['XAI_API_KEY'],
      piLogin: true,
    });
    expect(password).not.toHaveBeenCalled();
  });

  it("leaves the chosen model to Pi's stored login for that backend", async () => {
    const piDir = mkdtempSync(join(tmpdir(), 'archon-setup-pi-login-'));
    const envKeys = ['PI_CODING_AGENT_DIR', 'ARCHON_PI_AUTH_PATH', 'OPENROUTER_API_KEY'] as const;
    const saved = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
    try {
      for (const key of envKeys) delete process.env[key];
      process.env.PI_CODING_AGENT_DIR = piDir;
      // The entry Pi's OpenRouter login writes.
      writeFileSync(
        join(piDir, 'auth.json'),
        JSON.stringify({
          openrouter: {
            type: 'oauth',
            access: 'stored',
            refresh: '',
            expires: Number.MAX_SAFE_INTEGER,
          },
        })
      );
      spies.push(
        spyOn(prompts, 'select')
          .mockRejectedValue(new Error('unexpected select'))
          .mockResolvedValueOnce('openrouter')
          .mockResolvedValueOnce('piLogin')
      );
      const password = spyOn(prompts, 'password').mockResolvedValue('');
      spies.push(password);

      const config = await collectPiConfig();
      expect(config).toEqual({
        model: 'openrouter/qwen/qwen3-coder',
        apiKeyEnvVar: 'OPENROUTER_API_KEY',
        apiKeyEnvVars: ['OPENROUTER_API_KEY'],
        piLogin: true,
      });
      expect(password).not.toHaveBeenCalled();
      expect(
        await new PiProvider().checkCredential({
          model: config.model,
          env: {},
          signal: new AbortController().signal,
        })
      ).toEqual({ state: 'usable', source: 'native' });
    } finally {
      for (const key of envKeys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      await removeTempTree(piDir);
    }
  });

  it('returns the key and its env var when the user provides one', async () => {
    answer('apiKey');
    spies.push(spyOn(prompts, 'password').mockResolvedValue('  xai-key  '));

    expect(await collectPiConfig()).toEqual({
      model: 'xai/grok-4.7',
      apiKey: 'xai-key',
      apiKeyEnvVar: 'XAI_API_KEY',
      apiKeyEnvVars: ['XAI_API_KEY'],
      piLogin: false,
    });
  });

  it('hints that a Claude subscription login through Pi is not supported', async () => {
    const select = spyOn(prompts, 'select')
      .mockRejectedValue(new Error('unexpected select'))
      .mockResolvedValueOnce('anthropic')
      .mockResolvedValueOnce('piLogin');
    spies.push(select);

    expect(await collectPiConfig()).toEqual({
      model: 'anthropic/claude-haiku-4-5',
      apiKeyEnvVar: 'ANTHROPIC_API_KEY',
      apiKeyEnvVars: ['ANTHROPIC_API_KEY'],
      piLogin: true,
    });
    const authQuestion = select.mock.calls[1]?.[0] as {
      options: { value: string; hint?: string }[];
    };
    const piLogin = authQuestion.options.find(o => o.value === 'piLogin');
    expect(piLogin?.hint).toContain('`provider: claude`');
  });

  it('treats an empty key as skipped instead of crashing', async () => {
    answer('apiKey');
    // clack 1.x resolves `undefined` when Enter is pressed on an empty password.
    spies.push(spyOn(prompts, 'password').mockResolvedValue(undefined as unknown as string));

    expect(await collectPiConfig()).toEqual({
      model: 'xai/grok-4.7',
      apiKeyEnvVar: 'XAI_API_KEY',
      apiKeyEnvVars: ['XAI_API_KEY'],
      piLogin: false,
    });
  });
});
