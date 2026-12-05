import {
  mockCreateAgentSession,
  mockCreateBashTool,
  mockCreatePowerShellTool,
  mockCreateReadTool,
  mockSettingsManagerInMemory,
  consume,
  resetScript,
  scriptedAgentEnd,
} from './provider-test-fixture';
import { delimiter } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { PiProvider } from './provider';
describe('PiProvider tools', () => {
  test('nodeConfig.effort=medium passes thinkingLevel', async () => {
    process.env.GEMINI_API_KEY = 'sk-test';
    resetScript(scriptedAgentEnd());

    await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'google/gemini-2.5-pro',
        nodeConfig: { effort: 'medium' },
      })
    );

    const [callArgs] = mockCreateAgentSession.mock.calls[0] as [Record<string, unknown>];
    expect(callArgs.thinkingLevel).toBe('medium');
  });

  test('nodeConfig.allowed_tools filters Pi built-in tools', async () => {
    process.env.GEMINI_API_KEY = 'sk-test';
    resetScript(scriptedAgentEnd());

    await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'google/gemini-2.5-pro',
        nodeConfig: { allowed_tools: ['read', 'grep'] },
      })
    );

    const [callArgs] = mockCreateAgentSession.mock.calls[0] as [Record<string, unknown>];
    // Pi 0.68+: customTools holds the actual Tool objects; noTools: "builtin"
    // suppresses Pi's default built-in set so customTools is authoritative for the built-in payload.
    expect(Array.isArray(callArgs.customTools)).toBe(true);
    expect(callArgs.noTools).toBe('builtin');
    const tools = callArgs.customTools as Array<{ __piTool: string }>;
    expect(tools.map(t => t.__piTool).sort()).toEqual(['grep', 'read']);
  });

  test('nodeConfig.allowed_tools: [] suppresses Pi built-in tools', async () => {
    process.env.GEMINI_API_KEY = 'sk-test';
    resetScript(scriptedAgentEnd());

    await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'google/gemini-2.5-pro',
        nodeConfig: { allowed_tools: [] },
      })
    );

    const [callArgs] = mockCreateAgentSession.mock.calls[0] as [Record<string, unknown>];
    // Suppresses built-ins; the mocked session does not prove extension-tool isolation.
    expect(callArgs.customTools).toEqual([]);
    expect(callArgs.noTools).toBe('builtin');
  });

  test('unknown tool names yield a pi.unknown_tools warning', async () => {
    process.env.GEMINI_API_KEY = 'sk-test';
    resetScript(scriptedAgentEnd());

    const { chunks } = await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'google/gemini-2.5-pro',
        nodeConfig: { allowed_tools: ['read', 'WebFetch'] },
      })
    );

    const warnings = chunks.filter(
      (c): c is { type: 'warning'; code: string; message: string } =>
        typeof c === 'object' && c !== null && (c as { type?: string }).type === 'warning'
    );
    expect(
      warnings.some(c => c.code === 'pi.unknown_tools' && c.message.includes('WebFetch'))
    ).toBe(true);
  });

  test('denied_tools alone starts from full built-in set', async () => {
    process.env.GEMINI_API_KEY = 'sk-test';
    resetScript(scriptedAgentEnd());

    await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'google/gemini-2.5-pro',
        nodeConfig: { denied_tools: ['bash', 'write'] },
      })
    );

    const [callArgs] = mockCreateAgentSession.mock.calls[0] as [Record<string, unknown>];
    const tools = callArgs.customTools as Array<{ __piTool: string }>;
    expect(callArgs.noTools).toBe('builtin');
    // Pi has 7 built-ins, 2 denied → 5 remain
    expect(tools).toHaveLength(5);
    expect(tools.find(t => t.__piTool === 'bash')).toBeUndefined();
    expect(tools.find(t => t.__piTool === 'write')).toBeUndefined();
  });

  test('no allowed_tools / denied_tools leaves Pi default tools in place', async () => {
    process.env.GEMINI_API_KEY = 'sk-test';
    resetScript(scriptedAgentEnd());

    await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'google/gemini-2.5-pro',
      })
    );

    const [callArgs] = mockCreateAgentSession.mock.calls[0] as [Record<string, unknown>];
    // No overrides → neither customTools nor noTools should be set; Pi uses
    // its default built-in tools.
    expect('customTools' in callArgs).toBe(false);
    expect('noTools' in callArgs).toBe(false);
  });

  test('requestOptions.env with no tool restrictions overrides Pi defaults with env-aware bash', async () => {
    process.env.GEMINI_API_KEY = 'sk-test';
    resetScript(scriptedAgentEnd());

    await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'google/gemini-2.5-pro',
        env: { DATABASE_URL: 'postgres://managed' },
      })
    );

    const [callArgs] = mockCreateAgentSession.mock.calls[0] as [Record<string, unknown>];
    // Env present → we override Pi's built-in defaults so bash sees the env.
    const tools = callArgs.customTools as Array<{ __piTool: string }>;
    expect(Array.isArray(tools)).toBe(true);
    expect(callArgs.noTools).toBe('builtin');
    expect(tools.map(t => t.__piTool).sort()).toEqual(['bash', 'edit', 'read', 'write']);

    const bashCall = mockCreateBashTool.mock.calls.find(call => call[1] !== undefined);
    expect(bashCall).toBeDefined();
    const bashOptions = bashCall![1] as { spawnHook: (c: unknown) => unknown };
    expect(typeof bashOptions.spawnHook).toBe('function');

    // The spawnHook must merge caller env OVER Pi's inherited baseline, matching
    // Claude's { ...subprocessEnv, ...requestOptions.env } and Codex's buildCodexEnv.
    const merged = bashOptions.spawnHook({
      command: 'echo',
      cwd: '/tmp',
      env: { PATH: '/usr/bin', DATABASE_URL: 'postgres://stale' },
    }) as { env: Record<string, string> };
    expect(merged.env.PATH).toBe('/usr/bin');
    expect(merged.env.DATABASE_URL).toBe('postgres://managed');
  });

  test('requestOptions.env threads through to bash tool when allowed_tools includes bash', async () => {
    process.env.GEMINI_API_KEY = 'sk-test';
    resetScript(scriptedAgentEnd());

    await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'google/gemini-2.5-pro',
        nodeConfig: { allowed_tools: ['read', 'bash'] },
        env: { STRIPE_KEY: 'sk_test_abc' },
      })
    );

    const bashCall = mockCreateBashTool.mock.calls.find(call => call[1] !== undefined);
    expect(bashCall).toBeDefined();
    const bashOptions = bashCall![1] as { spawnHook: (c: unknown) => unknown };
    const merged = bashOptions.spawnHook({
      command: 'echo',
      cwd: '/tmp',
      env: { PATH: '/usr/bin' },
    }) as { env: Record<string, string> };
    expect(merged.env.STRIPE_KEY).toBe('sk_test_abc');
    expect(merged.env.PATH).toBe('/usr/bin');
  });

  test('a caller PATH goes first and keeps Pi bin dir entries after it', async () => {
    process.env.GEMINI_API_KEY = 'sk-test';
    resetScript(scriptedAgentEnd());

    await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'google/gemini-2.5-pro',
        env: { PATH: ['/archon/gh-shim', '/usr/bin'].join(delimiter) },
      })
    );

    const bashCall = mockCreateBashTool.mock.calls.find(call => call[1] !== undefined);
    const bashOptions = bashCall![1] as { spawnHook: (c: unknown) => unknown };
    const merged = bashOptions.spawnHook({
      command: 'echo',
      cwd: '/tmp',
      env: { PATH: ['/pi/agent/bin', '/usr/bin'].join(delimiter) },
    }) as { env: Record<string, string> };
    expect(merged.env.PATH).toBe(['/archon/gh-shim', '/usr/bin', '/pi/agent/bin'].join(delimiter));
  });

  test('a caller PATH keeps the empty entries of Pi baseline PATH', async () => {
    process.env.GEMINI_API_KEY = 'sk-test';
    resetScript(scriptedAgentEnd());

    await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'google/gemini-2.5-pro',
        env: { PATH: '/archon/gh-shim' },
      })
    );

    const bashCall = mockCreateBashTool.mock.calls.find(call => call[1] !== undefined);
    const bashOptions = bashCall![1] as { spawnHook: (c: unknown) => unknown };
    const merged = bashOptions.spawnHook({
      command: 'echo',
      cwd: '/tmp',
      env: { PATH: ['/bin', '', '/usr/bin'].join(delimiter) },
    }) as { env: Record<string, string> };
    expect(merged.env.PATH).toBe(['/archon/gh-shim', '/bin', '', '/usr/bin'].join(delimiter));
  });

  test('a caller PATH merges into a Pi env that spells the key Path', async () => {
    process.env.GEMINI_API_KEY = 'sk-test';
    resetScript(scriptedAgentEnd());

    await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'google/gemini-2.5-pro',
        env: { PATH: '/archon/gh-shim' },
      })
    );

    const bashCall = mockCreateBashTool.mock.calls.find(call => call[1] !== undefined);
    const bashOptions = bashCall![1] as { spawnHook: (c: unknown) => unknown };
    const merged = bashOptions.spawnHook({
      command: 'echo',
      cwd: '/tmp',
      env: { Path: '/pi/agent/bin' },
    }) as { env: Record<string, string> };
    expect(merged.env.Path).toBe(['/archon/gh-shim', '/pi/agent/bin'].join(delimiter));
    expect(merged.env.PATH).toBeUndefined();
  });

  // The deadline is the only thing supplied, so it must not cost the node Pi's own set: the two
  // shells are registered over Pi's definitions and left inactive, and Pi still builds the rest —
  // its `read` with `images.autoResize`, and any tool an extension adds.
  test('assistants.pi.shellTimeoutMs registers the two shells without replacing Pi’s set', async () => {
    process.env.GEMINI_API_KEY = 'sk-test';
    resetScript(scriptedAgentEnd());
    mockCreateBashTool.mockClear();
    mockCreatePowerShellTool.mockClear();

    await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'google/gemini-2.5-pro',
        assistantConfig: { shellTimeoutMs: 1_800_000 },
      })
    );

    const bash = mockCreateBashTool.mock.calls[0] as [string, { operations?: unknown }];
    expect(bash[1].operations).toBeDefined();

    const [callArgs] = mockCreateAgentSession.mock.calls[0] as [Record<string, unknown>];
    const tools = callArgs.customTools as { name: string; defaultActive?: boolean }[];
    expect(tools.map(tool => [tool.name, tool.defaultActive])).toEqual([
      ['bash', false],
      ['powershell', false],
    ]);
    // Pi's built-ins are not suppressed, so Pi activates its own set from `defaultTools`.
    expect('noTools' in callArgs).toBe(false);
  });

  // Pi builds its own `read` with this setting; a `read` Archon builds has to carry it, or a node
  // that restricts tools would re-enable image resizing the operator turned off.
  test('a rebuilt read tool carries Pi’s images.autoResize setting', async () => {
    process.env.GEMINI_API_KEY = 'sk-test';
    resetScript(scriptedAgentEnd());
    mockCreateReadTool.mockClear();
    mockSettingsManagerInMemory.mockImplementationOnce(() => ({
      getDefaultTools: () => undefined,
      getShellPath: () => undefined,
      getShellCommandPrefix: () => undefined,
      getImageAutoResize: () => false,
    }));

    await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'google/gemini-2.5-pro',
        nodeConfig: { allowed_tools: ['read'] },
      })
    );

    const read = mockCreateReadTool.mock.calls[0] as [string, { autoResizeImages?: boolean }];
    expect(read[1].autoResizeImages).toBe(false);
  });

  test('a node that restricts tools still replaces Pi’s set', async () => {
    process.env.GEMINI_API_KEY = 'sk-test';
    resetScript(scriptedAgentEnd());

    await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'google/gemini-2.5-pro',
        assistantConfig: { shellTimeoutMs: 1_800_000 },
        nodeConfig: { allowed_tools: ['read'] },
      })
    );

    const [callArgs] = mockCreateAgentSession.mock.calls[0] as [Record<string, unknown>];
    expect(callArgs.noTools).toBe('builtin');
    const tools = callArgs.customTools as { name: string }[];
    expect(tools.map(tool => tool.name)).toEqual(['read']);
  });

  test('no shellTimeoutMs leaves the bash tool untouched', async () => {
    process.env.GEMINI_API_KEY = 'sk-test';
    resetScript(scriptedAgentEnd());
    mockCreateBashTool.mockClear();

    await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, { model: 'google/gemini-2.5-pro' })
    );

    // Nothing for Archon to supply: the session starts without customTools and Pi builds its own.
    expect(mockCreateBashTool).not.toHaveBeenCalled();
  });

  test('a Pi shellPath setting reaches the bash tool Archon builds', async () => {
    process.env.GEMINI_API_KEY = 'sk-test';
    resetScript(scriptedAgentEnd());
    mockCreateBashTool.mockClear();
    mockSettingsManagerInMemory.mockImplementationOnce(() => ({
      getDefaultTools: () => undefined,
      getShellPath: () => '/bin/zsh',
      getShellCommandPrefix: () => undefined,
      getImageAutoResize: () => true,
    }));

    await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'google/gemini-2.5-pro',
        nodeConfig: { allowed_tools: ['bash'] },
      })
    );

    // Pi applies its own `shellPath` setting only inside the operations it builds, so a tool
    // Archon supplies operations to has to carry the path itself.
    const bash = mockCreateBashTool.mock.calls[0] as [string, { operations?: unknown }];
    expect(bash[1].operations).toBeDefined();
  });

  test('a Pi shellCommandPrefix setting reaches the bash tool Archon builds', async () => {
    process.env.GEMINI_API_KEY = 'sk-test';
    resetScript(scriptedAgentEnd());
    mockCreateBashTool.mockClear();
    mockSettingsManagerInMemory.mockImplementationOnce(() => ({
      getDefaultTools: () => undefined,
      getShellPath: () => undefined,
      getShellCommandPrefix: () => 'export PRELOADED=1',
      getImageAutoResize: () => true,
    }));

    await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'google/gemini-2.5-pro',
        nodeConfig: { allowed_tools: ['bash'] },
      })
    );

    const bash = mockCreateBashTool.mock.calls[0] as [string, { commandPrefix?: string }];
    expect(bash[1].commandPrefix).toBe('export PRELOADED=1');
  });

  test('a shell deadline reaches the PowerShell tool too', async () => {
    process.env.GEMINI_API_KEY = 'sk-test';
    resetScript(scriptedAgentEnd());
    mockCreatePowerShellTool.mockClear();
    mockSettingsManagerInMemory.mockImplementationOnce(() => ({
      // `powershell` reaches Pi through the user's defaultTools setting, not `allowed_tools`.
      getDefaultTools: () => ['read', 'powershell'],
      getShellPath: () => undefined,
      getShellCommandPrefix: () => undefined,
      getImageAutoResize: () => true,
    }));

    await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'google/gemini-2.5-pro',
        assistantConfig: { shellTimeoutMs: 1_800_000 },
      })
    );

    const shell = mockCreatePowerShellTool.mock.calls[0] as [string, { operations?: unknown }];
    expect(shell[1].operations).toBeDefined();
  });

  test('empty requestOptions.env does NOT construct a spawnHook', async () => {
    process.env.GEMINI_API_KEY = 'sk-test';
    resetScript(scriptedAgentEnd());

    await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'google/gemini-2.5-pro',
        env: {},
      })
    );

    // Every createBashTool call in this test path is either (cwd) or (cwd, undefined).
    for (const call of mockCreateBashTool.mock.calls) {
      expect(call[1]).toBeUndefined();
    }
  });

  test("the user's Pi defaultTools setting survives when output_format adds a tool", async () => {
    process.env.GEMINI_API_KEY = 'sk-test';
    resetScript(scriptedAgentEnd());
    mockSettingsManagerInMemory.mockImplementationOnce(() => ({
      getDefaultTools: () => ['read', 'grep', 'ls', 'powershell'],
      getShellPath: () => undefined,
      getShellCommandPrefix: () => undefined,
      getImageAutoResize: () => true,
    }));

    await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'google/gemini-2.5-pro',
        outputFormat: { type: 'json_schema', schema: { type: 'object' } },
      })
    );

    const [callArgs] = mockCreateAgentSession.mock.calls[0] as [Record<string, unknown>];
    const tools = callArgs.customTools as { __piTool?: string; name?: string }[];
    expect(tools.map(t => t.__piTool ?? t.name)).toEqual([
      'read',
      'grep',
      'ls',
      'powershell',
      'structured_output',
    ]);
  });

  test("the user's Pi defaultTools setting survives env-aware bash injection", async () => {
    process.env.GEMINI_API_KEY = 'sk-test';
    resetScript(scriptedAgentEnd());
    mockSettingsManagerInMemory.mockImplementationOnce(() => ({
      getDefaultTools: () => ['read', 'bash', 'powershell'],
      getShellPath: () => undefined,
      getShellCommandPrefix: () => undefined,
      getImageAutoResize: () => true,
    }));

    await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'google/gemini-2.5-pro',
        env: { DATABASE_URL: 'postgres://managed' },
      })
    );

    const [callArgs] = mockCreateAgentSession.mock.calls[0] as [Record<string, unknown>];
    const tools = callArgs.customTools as { __piTool: string }[];
    expect(tools.map(t => t.__piTool)).toEqual(['read', 'bash', 'powershell']);
    const powershellOptions = mockCreatePowerShellTool.mock.calls.at(-1)?.[1] as
      | { spawnHook?: unknown }
      | undefined;
    expect(typeof powershellOptions?.spawnHook).toBe('function');
  });

  test.each(['read', 'structured_output'])(
    'a declared tool named %s is refused before a session starts',
    async name => {
      process.env.GEMINI_API_KEY = 'sk-test';
      resetScript(scriptedAgentEnd());
      mockCreateAgentSession.mockClear();

      const { failure } = await consume(
        new PiProvider().sendQuery('hi', '/tmp', undefined, {
          model: 'google/gemini-2.5-pro',
          outputFormat: { type: 'json_schema', schema: { type: 'object' } },
          nativeTools: [
            {
              name,
              description: 'A declared tool',
              inputSchema: { jsonSchema: { type: 'object' } },
              handler: async () => 'ran',
            },
          ],
        })
      );

      expect(failure?.class).toBe('misconfigured');
      expect(mockCreateAgentSession).not.toHaveBeenCalled();
    }
  );
});
