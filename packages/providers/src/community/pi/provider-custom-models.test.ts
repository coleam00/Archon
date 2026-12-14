import { removeTempTree } from '@archon/paths/test-utils';
import {
  capturedListener,
  scriptedEvents,
  mockPrompt,
  mockBindExtensions,
  mockCreateAgentSession,
  mockModelRegistryConstruct,
  mockModelRuntimeCreate,
  consume,
  resetScript,
  scriptedAgentEnd,
} from './provider-test-fixture';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, test } from 'bun:test';
import { PiProvider } from './provider';
describe('PiProvider custom models', () => {
  /**
   * Point PI_CODING_AGENT_DIR at a scratch models.json whose `provider` entry
   * has a `${MYGW_API_KEY}` apiKey, so sendQuery writes a per-call file.
   */
  async function withTemplatedUserModels(
    provider: string,
    run: () => Promise<void>
  ): Promise<void> {
    const userModelsDir = mkdtempSync(join(tmpdir(), 'archon-pi-test-user-models-lifetime-'));
    writeFileSync(
      join(userModelsDir, 'models.json'),
      JSON.stringify({
        providers: {
          [provider]: {
            baseUrl: 'https://gateway.example/v1',
            api: 'openai-completions',
            apiKey: 'prefix-${MYGW_API_KEY}',
            models: [{ id: 'demo' }],
          },
        },
      })
    );
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = userModelsDir;
    try {
      await run();
    } finally {
      const perCallPath = mockModelRuntimeCreate.mock.calls[0]?.[0]?.modelsPath;
      if (perCallPath) rmSync(perCallPath, { force: true });
      await removeTempTree(userModelsDir);
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }
  }

  function perCallModelsPath(): string {
    const createArgs = mockModelRuntimeCreate.mock.calls[0]?.[0];
    expect(createArgs?.modelsPath).toBeDefined();
    return createArgs?.modelsPath as string;
  }

  test('custom provider: per-call models.json lives until the session ends', async () => {
    let existedDuringPrompt: boolean | undefined;
    mockPrompt.mockImplementationOnce(async () => {
      existedDuringPrompt = existsSync(perCallModelsPath());
      for (const ev of scriptedEvents) capturedListener?.(ev);
    });
    resetScript(scriptedAgentEnd());
    await withTemplatedUserModels('mygw', async () => {
      const { failure } = await consume(
        new PiProvider().sendQuery('hi', '/tmp', undefined, {
          model: 'mygw/demo',
          env: { MYGW_API_KEY: 'request-secret' },
          protectedEnvKeys: [],
        })
      );
      expect(failure).toBeUndefined();
      expect(existedDuringPrompt).toBe(true);
      expect(existsSync(perCallModelsPath())).toBe(false);
    });
  });

  test.each([
    {
      exit: 'a model lookup miss',
      provider: 'nonexistent',
      arrange: (): void => undefined,
      abortSignal: undefined,
      sessions: 1,
    },
    {
      exit: 'a model registry construction failure',
      provider: 'mygw',
      arrange: (): void => {
        mockModelRegistryConstruct.mockImplementationOnce(() => {
          throw new Error('registry construction failed');
        });
      },
      abortSignal: undefined,
      sessions: 0,
    },
    {
      exit: 'an extension failure',
      provider: 'mygw',
      arrange: (): void => {
        mockBindExtensions.mockImplementationOnce(async () => {
          throw new Error('extension failed to bind');
        });
      },
      abortSignal: undefined,
      sessions: 1,
    },
    {
      exit: 'cancellation',
      provider: 'mygw',
      arrange: (): void => undefined,
      abortSignal: AbortSignal.abort(),
      sessions: 0,
    },
  ])('custom provider: per-call models.json is removed after $exit', async c => {
    c.arrange();
    resetScript(scriptedAgentEnd());
    await withTemplatedUserModels(c.provider, async () => {
      const { failure, error } = await consume(
        new PiProvider().sendQuery('hi', '/tmp', undefined, {
          model: `${c.provider}/demo`,
          env: { MYGW_API_KEY: 'request-secret' },
          protectedEnvKeys: [],
          abortSignal: c.abortSignal,
        })
      );
      expect(failure ?? error).toBeDefined();
      expect(mockCreateAgentSession).toHaveBeenCalledTimes(c.sessions);
      expect(existsSync(perCallModelsPath())).toBe(false);
    });
  });

  test('custom provider: per-call models.json is unlinked even when ModelRuntime.create throws', async () => {
    mockModelRuntimeCreate.mockImplementationOnce(async options => {
      expect(existsSync(options?.modelsPath ?? '')).toBe(true);
      throw new Error('simulated SDK failure');
    });
    await withTemplatedUserModels('mygw', async () => {
      const { failure } = await consume(
        new PiProvider().sendQuery('hi', '/tmp', undefined, {
          model: 'mygw/demo',
          env: { MYGW_API_KEY: 'request-secret' },
          protectedEnvKeys: [],
        })
      );
      expect(failure?.evidence).toContain('simulated SDK failure');
      expect(existsSync(perCallModelsPath())).toBe(false);
    });
  });

  test('custom provider: a filesystem error writing the per-call file fails the turn before the runtime starts', async () => {
    // A file occupying the directory path provokes a real FS error on every platform.
    const scratchTmp = mkdtempSync(join(tmpdir(), 'archon-pi-test-tmp-eexist-'));
    writeFileSync(join(scratchTmp, 'archon-pi-models'), 'file-occupying-the-dir-path');
    // node:os uses different temp-directory keys on POSIX and Windows.
    const tmpKeys = ['TMPDIR', 'TMP', 'TEMP'] as const;
    const previous = tmpKeys.map(key => process.env[key]);
    try {
      await withTemplatedUserModels('mygw', async () => {
        for (const key of tmpKeys) process.env[key] = scratchTmp;
        const { failure } = await consume(
          new PiProvider().sendQuery('hi', '/tmp', undefined, {
            model: 'mygw/demo',
            env: { MYGW_API_KEY: 'request-secret' },
            protectedEnvKeys: [],
          })
        );
        expect(failure?.evidence).toMatch(/EEXIST|file already exists/);
        expect(mockModelRuntimeCreate).not.toHaveBeenCalled();
      });
    } finally {
      tmpKeys.forEach((key, index) => {
        const value = previous[index];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      });
      await removeTempTree(scratchTmp);
    }
  });
});
