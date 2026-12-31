import {
  spyOnJsonStdout,
  firstJsonPayload,
  createTestWorkflowHost,
} from '../test-support/workflow-command-harness';
import { describe, it, expect, beforeEach, afterEach, spyOn, mock } from 'bun:test';
import { appendFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { makeTestWorkflowWithSource } from '@archon/workflows/test-utils';
import { missingInputsText } from '@archon/workflows/workflow-inputs';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import * as workflowHost from '../utils/workflow-host';
import { workflowDryRunCommand } from './workflow-run-owned';
import { dryRunDefinitions } from './workflow-run-definitions';
import { readSuppliedInputs } from './workflow-dry-run';
import { canonicalPath } from '@archon/paths/canonical-path';
import type { WorkflowRunOptions } from './workflow-shared';

/** `workflow dry-run` on `host`: the command builds its own host, so the test hands it this one. */
async function dryRunOn(
  host: WorkflowHost,
  cwd: string,
  workflowName: string,
  message: string,
  options: WorkflowRunOptions
): Promise<number> {
  const created = spyOn(workflowHost, 'createCliWorkflowHost').mockResolvedValue(host);
  try {
    return await workflowDryRunCommand(cwd, workflowName, message, options);
  } finally {
    created.mockRestore();
  }
}

describe('workflowDryRunCommand', () => {
  let stdoutSpy: ReturnType<typeof spyOn>;
  let consoleSpy: ReturnType<typeof spyOn>;

  beforeEach(async () => {
    stdoutSpy = spyOnJsonStdout();
    consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
    const { executeWorkflow } = await import('@archon/workflows/executor');
    const dryRun = await import('@archon/workflows/dry-run');
    (executeWorkflow as ReturnType<typeof mock>).mockClear();
    (dryRun.loadDryRunStubs as ReturnType<typeof mock>).mockClear();
    (dryRun.writeDryRunStubScaffold as ReturnType<typeof mock>).mockClear();
    (dryRun.dryRunWorkflow as ReturnType<typeof mock>).mockClear();
    (dryRun.formatDryRunTrace as ReturnType<typeof mock>).mockClear();
    (dryRun.dryRunWorkflow as ReturnType<typeof mock>).mockResolvedValue({
      workflow: 'plan',
      outcome: 'completed',
      authoredOutcome: null,
      trace: [],
      missingStubs: [],
      toleratedMissingStubs: [],
      unusedStubs: [],
      summary: 'done',
    });
    const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
    (discoverWorkflowsWithConfig as ReturnType<typeof mock>).mockResolvedValueOnce({
      workflows: [makeTestWorkflowWithSource({ name: 'plan' }, 'project')],
      errors: [],
    });
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    consoleSpy.mockRestore();
  });

  it('runs the simulator before real-run setup and writes one JSON document', async () => {
    const { executeWorkflow } = await import('@archon/workflows/executor');
    const dryRun = await import('@archon/workflows/dry-run');

    const stubs = { plan: { approved: false }, implement: 'scaffold output' };
    (dryRun.loadDryRunStubs as ReturnType<typeof mock>).mockResolvedValueOnce(stubs);

    await dryRunOn(createTestWorkflowHost(), '/test/path', 'plan', 'hello', {
      stubsPath: 'fixtures.yaml',
      defaultStubs: true,
      execCode: true,
      json: true,
    });

    expect(dryRun.loadDryRunStubs).toHaveBeenCalledWith(join('/test/path', 'fixtures.yaml'));
    expect(dryRun.dryRunWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        userMessage: 'hello',
        cwd: '/test/path',
        stubs,
        defaultStubs: true,
        execCode: true,
      })
    );
    expect(executeWorkflow).not.toHaveBeenCalled();
    expect(stdoutSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({
      workflow: 'plan',
      outcome: 'completed',
    });
    expect(consoleSpy).not.toHaveBeenCalled();
  });

  it('merges registered environment before run overrides and protects only effective DB values', async () => {
    const host = createTestWorkflowHost();
    const lookup = spyOn(host.records.codebases, 'findCodebaseByDefaultCwd').mockResolvedValue({
      id: 'cb-env',
      name: 'env',
      kind: 'repo',
      default_cwd: '/test/path',
      storage_key: null,
      repository_url: null,
      default_branch: null,
      ai_assistant_type: null,
      commands: {},
      created_at: new Date(0),
      updated_at: new Date(0),
    });
    const env = spyOn(host.deps.store, 'getCodebaseEnvVars').mockResolvedValue({
      ARCHON_DB_DIAGNOSTIC: 'db-value',
      BENCH_MODE: 'db-mode',
    });
    const dir = mkdtempSync(join(tmpdir(), 'archon-cli-dry-run-env-'));
    const configPath = join(dir, 'config.yaml');
    appendFileSync(configPath, 'env:\n  BENCH_MODE: run-mode\n');
    try {
      expect(process.env.ARCHON_DB_DIAGNOSTIC).toBeUndefined();
      const core = await import('@archon/core');
      (core.loadConfig as ReturnType<typeof mock>).mockResolvedValueOnce({
        assistant: 'claude',
        assistants: {},
        commands: {},
        envVars: { ARCHON_DB_DIAGNOSTIC: 'file-value', FILE_ONLY: 'kept' },
      });
      const dryRun = await import('@archon/workflows/dry-run');
      await dryRunOn(host, '/test/path', 'plan', '', {
        execCode: true,
        json: true,
        configPath,
      });
      expect(env).toHaveBeenCalledWith('cb-env');
      expect(dryRun.dryRunWorkflow).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            envVars: {
              ARCHON_DB_DIAGNOSTIC: 'db-value',
              BENCH_MODE: 'run-mode',
              FILE_ONLY: 'kept',
            },
            protectedCredentialValues: ['db-value'],
          }),
        })
      );
    } finally {
      lookup.mockRestore();
      env.mockRestore();
      await removeTempTree(dir);
    }
  });

  it('simulates stub-only runs without reading the registered environment', async () => {
    const host = createTestWorkflowHost();
    const lookup = spyOn(host.records.codebases, 'findCodebaseByDefaultCwd').mockResolvedValue({
      id: 'cb-env',
      name: 'env',
      kind: 'repo',
      default_cwd: '/test/path',
      storage_key: null,
      repository_url: null,
      default_branch: null,
      ai_assistant_type: null,
      commands: {},
      created_at: new Date(0),
      updated_at: new Date(0),
    });
    const env = spyOn(host.deps.store, 'getCodebaseEnvVars').mockRejectedValue(
      new Error('store unavailable')
    );
    try {
      const dryRun = await import('@archon/workflows/dry-run');
      await dryRunOn(host, '/test/path', 'plan', '', { json: true });
      expect(env).not.toHaveBeenCalled();
      expect(dryRun.dryRunWorkflow).toHaveBeenCalled();
      expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({ outcome: 'completed' });
    } finally {
      lookup.mockRestore();
      env.mockRestore();
    }
  });

  it('emits authored outcome in JSON without using it as the exit verdict', async () => {
    const dryRun = await import('@archon/workflows/dry-run');
    (dryRun.dryRunWorkflow as ReturnType<typeof mock>).mockResolvedValueOnce({
      workflow: 'plan',
      outcome: 'completed',
      authoredOutcome: 'failed',
      trace: [],
      missingStubs: [],
      toleratedMissingStubs: [],
      unusedStubs: [],
    });

    await expect(
      dryRunOn(createTestWorkflowHost(), '/test/path', 'plan', '', {
        json: true,
      })
    ).resolves.toBe(0);
    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({
      outcome: 'completed',
      authoredOutcome: 'failed',
    });
  });

  it('layers acting-user preferences before resolving dry-run model bindings', async () => {
    const previousUserId = process.env.ARCHON_USER_ID;
    process.env.ARCHON_USER_ID = 'dry-run-user';
    try {
      const core = await import('@archon/core');
      const dryRun = await import('@archon/workflows/dry-run');
      (core.loadConfig as ReturnType<typeof mock>).mockResolvedValueOnce({
        assistant: 'claude',
        assistants: {},
        tiers: {},
        aliases: {},
      });
      (core.getUserAiPrefs as ReturnType<typeof mock>).mockResolvedValueOnce({
        defaultProvider: 'codex',
        aliases: {
          '@personal': { provider: 'claude', model: 'opus' },
          '@planner': { provider: 'pi', model: 'openai/gpt-5.6' },
        },
      });

      await dryRunOn(createTestWorkflowHost(), '/test/path', 'plan', 'hello', {
        modelAssignments: ['large=@personal', '@planner=openai/next-model'],
      });

      const options = (dryRun.dryRunWorkflow as ReturnType<typeof mock>).mock.calls[0]?.[0] as {
        aiProfile: {
          defaultProvider: string;
          aliases: Record<string, { provider: string; model: string }>;
        };
      };
      expect(options.aiProfile.defaultProvider).toBe('codex');
      expect(options.aiProfile.aliases.large).toEqual({ provider: 'claude', model: 'opus' });
      expect(options.aiProfile.aliases['@planner']).toEqual({
        provider: 'pi',
        model: 'openai/next-model',
      });
    } finally {
      if (previousUserId === undefined) Reflect.deleteProperty(process.env, 'ARCHON_USER_ID');
      else process.env.ARCHON_USER_ID = previousUserId;
    }
  });

  it('applies the config file and then replaces only the explicit model binding', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'archon-cli-dry-run-config-'));
    const configPath = join(dir, 'config.minimax.yaml');
    appendFileSync(
      configPath,
      'tiers:\n  large: { provider: pi, model: minimax/MiniMax-M3 }\nenv:\n  BENCH_MODE: "1"\n'
    );
    try {
      const core = await import('@archon/core');
      const dryRun = await import('@archon/workflows/dry-run');
      (core.loadConfig as ReturnType<typeof mock>).mockResolvedValueOnce({
        assistant: 'claude',
        assistants: { claude: {}, pi: {} },
        tiers: {
          small: { provider: 'claude', model: 'haiku' },
          medium: { provider: 'claude', model: 'sonnet' },
          large: { provider: 'claude', model: 'opus' },
        },
        aliases: {},
        envVars: { LOWER: 'kept' },
        commands: {},
      });

      await dryRunOn(createTestWorkflowHost(), '/test/path', 'plan', 'hello', {
        configPath,
        modelAssignments: ['large=openai/gpt-5.6'],
      });

      const options = (dryRun.dryRunWorkflow as ReturnType<typeof mock>).mock.calls[0]?.[0] as {
        config: { envVars?: Record<string, string> };
        aiProfile: {
          aliases: Record<string, { provider: string; model: string }>;
        };
      };
      expect(options.config.envVars).toEqual({ LOWER: 'kept', BENCH_MODE: '1' });
      expect(options.aiProfile.aliases.large).toEqual({
        provider: 'pi',
        model: 'openai/gpt-5.6',
      });
      expect(options.aiProfile.aliases.small).toEqual({
        provider: 'claude',
        model: 'haiku',
      });
      expect(options.aiProfile.aliases.medium).toEqual({
        provider: 'claude',
        model: 'sonnet',
      });
    } finally {
      await removeTempTree(dir);
    }
  });

  it('writes a scaffold from the discovered workflow and exits before simulation', async () => {
    const { executeWorkflow } = await import('@archon/workflows/executor');
    const dryRun = await import('@archon/workflows/dry-run');

    await dryRunOn(createTestWorkflowHost(), '/test/path', 'plan', '', {
      stubsInitPath: 'fixtures/generated.yaml',
      json: true,
    });

    expect(dryRun.writeDryRunStubScaffold).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'plan' }),
      join('/test/path', 'fixtures/generated.yaml')
    );
    expect(dryRun.loadDryRunStubs).not.toHaveBeenCalled();
    expect(dryRun.dryRunWorkflow).not.toHaveBeenCalled();
    expect(executeWorkflow).not.toHaveBeenCalled();
    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toEqual({
      workflow: 'plan',
      stubsPath: join('/test/path', 'fixtures/generated.yaml'),
      nodeCount: 2,
    });
  });

  it('writes the human trace through guaranteed stdout delivery', async () => {
    const dryRun = await import('@archon/workflows/dry-run');

    await dryRunOn(createTestWorkflowHost(), '/test/path', 'plan', '', {});

    expect(dryRun.formatDryRunTrace).toHaveBeenCalled();
    expect(firstJsonPayload(stdoutSpy)).toBe('DRY RUN TRACE');
  });

  it('fails the dry run when the config is unreadable instead of reporting against defaults', async () => {
    // `loadConfig` returns defaults when there is no config file, so a throw means a
    // MALFORMED one. Swallowing it would print a clean-looking trace claiming every node
    // resolves to the default assistant — a plausible report of a run that cannot happen.
    const dryRun = await import('@archon/workflows/dry-run');
    const core = await import('@archon/core');
    (dryRun.dryRunWorkflow as ReturnType<typeof mock>).mockClear();
    (core.loadConfig as ReturnType<typeof mock>).mockRejectedValueOnce(
      new Error('bad yaml at .archon/config.yaml:7')
    );

    await expect(
      dryRunOn(createTestWorkflowHost(), '/test/path', 'plan', 'go', {})
    ).rejects.toThrow(/bad yaml/);

    expect(dryRun.dryRunWorkflow).not.toHaveBeenCalled();
  });

  it('rejects scaffold mode combined with simulation stub options', async () => {
    await expect(
      dryRunOn(createTestWorkflowHost(), '/test/path', 'plan', '', {
        stubsInitPath: 'generated.yaml',
        stubsPath: 'overrides.yaml',
      })
    ).rejects.toThrow('--stubs-init cannot be combined with --stubs');

    const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
    (discoverWorkflowsWithConfig as ReturnType<typeof mock>).mockResolvedValueOnce({
      workflows: [makeTestWorkflowWithSource({ name: 'plan' }, 'project')],
      errors: [],
    });
    await expect(
      dryRunOn(createTestWorkflowHost(), '/test/path', 'plan', '', {
        stubsInitPath: 'generated.yaml',
        defaultStubs: true,
      })
    ).rejects.toThrow('--stubs-init cannot be combined with --default-stubs');
  });

  it('a failed simulation under --json resolves to 1 with the trace as the only document', async () => {
    const dryRun = await import('@archon/workflows/dry-run');
    (dryRun.dryRunWorkflow as ReturnType<typeof mock>).mockResolvedValueOnce({
      workflow: 'plan',
      outcome: 'failed',
      authoredOutcome: 'succeeded',
      trace: [],
      missingStubs: ['node'],
      toleratedMissingStubs: [],
      unusedStubs: [],
    });

    // Resolving, not throwing, is what keeps the CLI's error reporter from writing a
    // second `{ ok: false }` document after the trace (#6952).
    const code = await dryRunOn(createTestWorkflowHost(), '/test/path', 'plan', '', {
      json: true,
    });

    expect(code).toBe(1);
    const stdout = stdoutSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('');
    const document = JSON.parse(stdout) as Record<string, unknown>;
    expect(document).toMatchObject({ outcome: 'failed', authoredOutcome: 'succeeded' });
    expect(document).not.toHaveProperty('ok');
  });

  it('a failure before the trace still rejects under --json', async () => {
    const dryRun = await import('@archon/workflows/dry-run');
    (dryRun.loadDryRunStubs as ReturnType<typeof mock>).mockRejectedValueOnce(
      new Error('Cannot read stubs file')
    );

    await expect(
      dryRunOn(createTestWorkflowHost(), '/test/path', 'plan', '', {
        json: true,
        stubsPath: 'missing.yaml',
      })
    ).rejects.toThrow('Cannot read stubs file');
    expect(dryRun.dryRunWorkflow).not.toHaveBeenCalled();
    expect(stdoutSpy).not.toHaveBeenCalled();
  });

  it('names only blocking missing stubs, never one an all_done join tolerated', async () => {
    const dryRun = await import('@archon/workflows/dry-run');
    (dryRun.dryRunWorkflow as ReturnType<typeof mock>).mockResolvedValueOnce({
      workflow: 'plan',
      outcome: 'failed',
      trace: [],
      missingStubs: ['join', 'node'],
      toleratedMissingStubs: ['join'],
      unusedStubs: [],
    });

    // The join never blocked anything, so pointing the reader at it alongside the
    // real cause sends them to the wrong node (#2869). One call, one mocked result:
    // asserting the absence in a second call would read the default mock instead.
    const error = await dryRunOn(createTestWorkflowHost(), '/test/path', 'plan', '', {}).then(
      () => undefined,
      (thrown: unknown) => thrown as Error
    );
    expect(error?.message).toBe('Dry-run failed; missing stubs: node');
  });

  it('falls back to the generic message when every missing stub was tolerated', async () => {
    const dryRun = await import('@archon/workflows/dry-run');
    (dryRun.dryRunWorkflow as ReturnType<typeof mock>).mockResolvedValueOnce({
      workflow: 'plan',
      outcome: 'failed',
      trace: [],
      missingStubs: ['join'],
      toleratedMissingStubs: ['join'],
      unusedStubs: [],
    });

    await expect(dryRunOn(createTestWorkflowHost(), '/test/path', 'plan', '', {})).rejects.toThrow(
      'See the trace for details'
    );
  });
});

describe('workflowDryRunCommand — --input declared inputs (#2610)', () => {
  let stdoutSpy: ReturnType<typeof spyOn>;
  let consoleSpy: ReturnType<typeof spyOn>;

  beforeEach(async () => {
    stdoutSpy = spyOnJsonStdout();
    consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
    const dryRun = await import('@archon/workflows/dry-run');
    (dryRun.dryRunWorkflow as ReturnType<typeof mock>).mockClear();
    const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
    (discoverWorkflowsWithConfig as ReturnType<typeof mock>).mockResolvedValueOnce({
      workflows: [
        makeTestWorkflowWithSource(
          {
            name: 'review-block',
            inputs: { diff: { required: true }, style: { default: 'strict' } },
          },
          'project'
        ),
        makeTestWorkflowWithSource(
          { name: 'fix', inputs: { task: { required: true, from: 'message' } } },
          'project'
        ),
      ],
      errors: [],
    });
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    consoleSpy.mockRestore();
  });

  it('passes only the supplied inputs to the simulator', async () => {
    // The simulator derives declared defaults itself, mirroring the executor's
    // `defaultRunInputs` merge at run start.
    const dryRun = await import('@archon/workflows/dry-run');

    await dryRunOn(createTestWorkflowHost(), '/repo/root', 'review-block', 'go', {
      inputs: ['diff=D1'],
    });

    expect(dryRun.dryRunWorkflow).toHaveBeenCalledTimes(1);
    const opts = (dryRun.dryRunWorkflow as ReturnType<typeof mock>).mock.calls[0][0] as {
      inputs?: Record<string, string>;
    };
    expect(opts.inputs).toEqual({ diff: 'D1' });
  });

  it('refuses a required input nothing supplies, like a real run', async () => {
    const dryRun = await import('@archon/workflows/dry-run');

    await expect(
      dryRunOn(createTestWorkflowHost(), '/repo/root', 'review-block', 'go', {})
    ).rejects.toThrow(/requires input 'diff'/);

    expect(dryRun.dryRunWorkflow).not.toHaveBeenCalled();
  });

  it('gives the message to the input it fills', async () => {
    const dryRun = await import('@archon/workflows/dry-run');

    await dryRunOn(createTestWorkflowHost(), '/repo/root', 'fix', 'the bug', {});
    expect((dryRun.dryRunWorkflow as ReturnType<typeof mock>).mock.calls[0][0]).toMatchObject({
      inputs: { task: 'the bug' },
    });
  });

  it('refuses a workflow that needs a message without one, like a real run', async () => {
    const dryRun = await import('@archon/workflows/dry-run');

    await expect(dryRunOn(createTestWorkflowHost(), '/repo/root', 'fix', ' ', {})).rejects.toThrow(
      missingInputsText({ name: 'fix', inputs: { task: { from: 'message' } } }, ['task'], () => '')
    );
    expect(dryRun.dryRunWorkflow).not.toHaveBeenCalled();
  });

  it('refuses an undeclared --input name', async () => {
    const dryRun = await import('@archon/workflows/dry-run');

    await expect(
      dryRunOn(createTestWorkflowHost(), '/repo/root', 'review-block', 'go', {
        inputs: ['diff=D1', 'stlye=terse'],
      })
    ).rejects.toThrow(/does not declare input 'stlye'/);

    expect(dryRun.dryRunWorkflow).not.toHaveBeenCalled();
  });
});

describe('readSuppliedInputs (#5678)', () => {
  it('keeps an --input value that names an existing file as that string', async () => {
    const path = import.meta.path; // this test file: it exists
    expect(await readSuppliedInputs({ inputs: [`big=${path}`] })).toEqual({ big: path });
  });

  it('reads --input-file as the file contents beside --input', async () => {
    const path = import.meta.path;
    expect(await readSuppliedInputs({ inputs: ['a=typed'], inputFiles: { b: path } })).toEqual({
      a: 'typed',
      b: await Bun.file(path).text(),
    });
  });

  it('refuses an input both flags name', async () => {
    await expect(
      readSuppliedInputs({ inputs: ['a=typed'], inputFiles: { a: import.meta.path } })
    ).rejects.toThrow("Input 'a' is given by both --input and --input-file");
  });
});

// Selection is shared with the resume executor (`selectRunWorkflow`); only a dry run resolves
// the workflow by name, so the name and diagnostic cases run through it.
describe('workflowDryRunCommand — workflow selection', () => {
  let stdoutSpy: ReturnType<typeof spyOn>;
  let consoleSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    stdoutSpy = spyOnJsonStdout();
    consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    consoleSpy.mockRestore();
  });

  it('should throw error when no workflows found', async () => {
    const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
    (discoverWorkflowsWithConfig as ReturnType<typeof mock>).mockResolvedValueOnce({
      workflows: [],
      errors: [],
    });

    await expect(
      dryRunOn(createTestWorkflowHost(), '/test/path', 'assist', 'hello', {})
    ).rejects.toThrow('No workflows found in .archon/workflows/');
  });

  it('does not print discovery diagnostic in json mode', async () => {
    const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
    (discoverWorkflowsWithConfig as ReturnType<typeof mock>).mockResolvedValueOnce({
      workflows: [makeTestWorkflowWithSource({ name: 'assist' }, 'project')],
      errors: [],
    });

    try {
      await dryRunOn(createTestWorkflowHost(), '/repo/root', 'assist', 'hello', {
        json: true,
      });
    } catch {
      // Downstream failure is acceptable; this test only verifies diagnostic suppression.
    }

    expect(consoleSpy).not.toHaveBeenCalledWith(expect.stringContaining('Discovery: root='));
  });

  // #2213 — `--json` silences the logger entirely (cli.ts sets the level to 'silent'),
  // so stderr is the only channel left. This asserts only the CHANNEL
  // (console.warn, not console.log).
  it('warns on stderr about keys the engine drops, even in json mode', async () => {
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
      (discoverWorkflowsWithConfig as ReturnType<typeof mock>).mockResolvedValueOnce({
        workflows: [
          makeTestWorkflowWithSource({ name: 'assist' }, 'project', [
            "Node 'plan': unknown key 'interactive' will be ignored.",
          ]),
        ],
        errors: [],
      });

      try {
        await dryRunOn(createTestWorkflowHost(), '/repo/root', 'assist', 'hello', {
          json: true,
        });
      } catch {
        // Downstream failure is acceptable; this test only checks the warning.
      }

      expect(warnSpy).toHaveBeenCalledWith("Warning: 'assist' declares keys the engine ignores:");
      expect(warnSpy).toHaveBeenCalledWith(
        "  - Node 'plan': unknown key 'interactive' will be ignored."
      );
      // Never on stdout — a --json caller must still get a parseable payload.
      expect(consoleSpy).not.toHaveBeenCalledWith(expect.stringContaining('unknown key'));
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('stays silent when the resolved workflow has no parse warnings', async () => {
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
      (discoverWorkflowsWithConfig as ReturnType<typeof mock>).mockResolvedValueOnce({
        workflows: [
          makeTestWorkflowWithSource({ name: 'assist' }, 'project'),
          // A DIFFERENT workflow's warnings must not leak into this run.
          makeTestWorkflowWithSource({ name: 'other' }, 'project', ["dropped 'interactive'"]),
        ],
        errors: [],
      });

      await dryRunOn(createTestWorkflowHost(), '/repo/root', 'assist', 'hello', {});

      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('the engine ignores'));
    } finally {
      warnSpy.mockRestore();
    }
  });

  // #2781 — the deprecation notice rides the same stderr channel as the parse
  // warnings above, with the same --json-purity rationale.
  it('warns on stderr about a deprecated workflow', async () => {
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
      (discoverWorkflowsWithConfig as ReturnType<typeof mock>).mockResolvedValueOnce({
        workflows: [
          makeTestWorkflowWithSource({
            name: 'assist',
            deprecated: { message: 'Switch to the sdlc pack instead.' },
          }),
        ],
        errors: [],
      });

      try {
        await dryRunOn(createTestWorkflowHost(), '/repo/root', 'assist', 'hello', {});
      } catch {
        // Downstream failure is acceptable; this test only checks the notice.
      }

      expect(warnSpy).toHaveBeenCalledWith(
        '⚠️ `assist` is deprecated and will be removed in an upcoming release. ' +
          'Switch to the sdlc pack instead. ' +
          'To keep using this workflow after removal, copy the workflow file into your project ' +
          '`.archon/workflows/` or your global `~/.archon/workflows/`.'
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('stays silent when the resolved workflow is not deprecated', async () => {
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
      (discoverWorkflowsWithConfig as ReturnType<typeof mock>).mockResolvedValueOnce({
        workflows: [makeTestWorkflowWithSource({ name: 'assist' }, 'project')],
        errors: [],
      });

      try {
        await dryRunOn(createTestWorkflowHost(), '/repo/root', 'assist', 'hello', {});
      } catch {
        // Downstream failure is acceptable; this test only checks silence.
      }

      expect(warnSpy).not.toHaveBeenCalledWith(
        expect.stringContaining('will be removed in an upcoming release')
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('does not print discovery diagnostic in quiet mode', async () => {
    const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
    (discoverWorkflowsWithConfig as ReturnType<typeof mock>).mockResolvedValueOnce({
      workflows: [makeTestWorkflowWithSource({ name: 'assist' }, 'project')],
      errors: [],
    });

    try {
      await dryRunOn(createTestWorkflowHost(), '/repo/root', 'assist', 'hello', {
        quiet: true,
      });
    } catch {
      // Downstream failure is acceptable; this test only verifies diagnostic suppression.
    }

    expect(consoleSpy).not.toHaveBeenCalledWith(expect.stringContaining('Discovery: root='));
  });

  it('rejects a non-exact name with suggestions', async () => {
    const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
    (discoverWorkflowsWithConfig as ReturnType<typeof mock>).mockResolvedValueOnce({
      workflows: [makeTestWorkflowWithSource({ name: 'archon-review' })],
      errors: [],
    });

    const run = dryRunOn(createTestWorkflowHost(), '/test/path', 'review', 'hello', {});
    await expect(run).rejects.toThrow("Workflow 'review' not found");
    await expect(run).rejects.toThrow('Did you mean:\n  - archon-review');
  });

  it('suggests names on an exact miss despite a differently cased load error', async () => {
    const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
    (discoverWorkflowsWithConfig as ReturnType<typeof mock>).mockResolvedValueOnce({
      workflows: [makeTestWorkflowWithSource({ name: 'archon-review' })],
      errors: [
        {
          filename: '/workflows/duplicate.yaml',
          workflowName: 'ARCHON-REVIEW',
          error: "Duplicate workflow name 'ARCHON-REVIEW'",
          errorType: 'validation_error',
        },
      ],
    });

    const run = dryRunOn(createTestWorkflowHost(), '/test/path', 'Archon-review', 'hello', {});
    await expect(run).rejects.toThrow("Workflow 'Archon-review' not found");
    await expect(run).rejects.toThrow('Did you mean:\n  - archon-review');
  });
});

describe('dryRunDefinitions', () => {
  it('carries the registered project, so a missing base branch can name the command that fixes it', async () => {
    const host = createTestWorkflowHost();
    const dir = await canonicalPath(mkdtempSync(join(tmpdir(), 'archon-cli-dry-run-project-')));
    spyOn(host.records.codebases, 'findCodebaseByDefaultCwd').mockResolvedValue({
      id: 'cb-1',
      name: 'acme/widget',
      kind: 'repo',
      default_cwd: dir,
      storage_key: null,
      repository_url: null,
      default_branch: 'missing',
      ai_assistant_type: null,
      commands: {},
      created_at: new Date(0),
      updated_at: new Date(0),
    });
    try {
      const input = await dryRunDefinitions(host, dir);
      expect(input?.defaultBranch).toBe('missing');
      expect(input?.project).toEqual({ id: 'cb-1', name: 'acme/widget' });
    } finally {
      removeTempTree(dir);
    }
  });
});

describe('workflowDryRunCommand — include-only block', () => {
  it('refuses a block with a session input before simulating it', async () => {
    const consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
    const dryRun = await import('@archon/workflows/dry-run');
    (dryRun.dryRunWorkflow as ReturnType<typeof mock>).mockClear();
    const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
    (discoverWorkflowsWithConfig as ReturnType<typeof mock>).mockResolvedValueOnce({
      workflows: [
        makeTestWorkflowWithSource(
          { name: 'review-cycle', inputs: { implementor: { session: true } } },
          'project'
        ),
      ],
      errors: [],
    });
    try {
      await expect(
        dryRunOn(createTestWorkflowHost(), '/repo/root', 'review-cycle', 'go', {})
      ).rejects.toThrow(/session input 'implementor'.*must be included/);
      expect(dryRun.dryRunWorkflow).not.toHaveBeenCalled();
    } finally {
      consoleSpy.mockRestore();
    }
  });
});
