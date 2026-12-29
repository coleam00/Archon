// @archon-test-isolated
import { foldDagResumeSnapshot } from '../../../dag-resume-snapshot';
import { describe, it, expect, beforeEach, afterEach, mock, spyOn } from 'bun:test';
import { chmod, mkdir, writeFile, readFile } from 'fs/promises';
import { existsSync } from 'fs';
import { removeTempTree, testTimeout } from '@archon/paths/test-utils';
import * as subprocess from '../../../subprocess';
import { recordNodeProcessTrees } from '../../../subprocess';
import { parseWorkflow } from '../../../loader';
import { join } from 'path';
import { tmpdir } from 'os';
import * as git from '@archon/git';
import {
  type MockWorkflowStore,
  mockClaudeCapabilities,
  mockSendQueryDag,
  mockGetAgentProviderDag,
  createMockDeps,
  createMockPlatform,
  deliveredMessages,
  persistedEvents,
  minimalConfig,
  stubMissingContainer,
  spyOnNodeExec,
  nodeDockerCalls,
  dagOptions,
  makeWorkflowRun,
  valueAtEnvLimit,
  nodeExecCalls,
} from '../../test-utils';
import { executeDagWorkflow } from '../../../dag-executor';
import { type RunChildWorkflowFn } from '../../child-run';
import type { DagNode, ExecNode } from '../../../schemas';
import type { WorkflowConfig } from '../../../deps';
import {
  captureWorkflowSource,
  capturedSourceRoots,
  type WorkflowSourceRoots,
} from '../../../workflow-source';
import * as sourceLoader from '../../../workflow-source/load';
import { WorkflowSourceUnavailableError } from '../../../workflow-source';
import { CONTAINER_MARKER_PROBE } from '../../../checkout-observation';

describe('executeDagWorkflow -- script node injection hardening (#2115)', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = join(
      tmpdir(),
      `dag-script-hardening-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    await mkdir(testDir, { recursive: true });
    mockSendQueryDag.mockClear();
    mockGetAgentProviderDag.mockClear();
  });

  afterEach(async () => {
    // force: true already no-ops on a missing dir — any other failure (EBUSY/EPERM)
    // should surface, not be swallowed.
    await removeTempTree(testDir);
  });

  it('bun script delivers the user message via env var, never spliced into source', async () => {
    const execSpy = spyOnNodeExec().mockResolvedValue({ stdout: 'ok\n', stderr: '' });
    try {
      const workflowRun = makeWorkflowRun('script-inject-bun', {
        workflow_name: 'script-inject',
        conversation_id: 'conv-script-inject',
        // If this were text-substituted into TS source the string literal would close
        // and execSync would run; delivered as an env var it stays inert data.
        user_message: '"); require("child_process").execSync("touch pwned"); //',
      });

      const scriptNode: ExecNode = {
        id: 'safe',
        kind: 'exec',
        script: 'console.log(process.env.ARGUMENTS)',
        runtime: 'bun',
      };

      await executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(),
          conversationId: 'conv-script-inject',
          cwd: testDir,
          workflow: { name: 'script-inject-test', nodes: [scriptNode] },
          workflowRun,
        })
      );

      const nodeCalls = nodeExecCalls(execSpy.mock.calls);
      expect(nodeCalls).toHaveLength(1);
      const [cmd, args, opts] = nodeCalls[0] as [
        string,
        string[],
        { env: NodeJS.ProcessEnv; input?: string },
      ];
      expect(cmd).toBe('bun');
      // Source is byte-identical to the author's body — the payload never appears in it.
      expect(args).toEqual([
        '--no-env-file',
        expect.stringMatching(/^--preload=.*script-api/),
        '-',
      ]);
      expect(args.join(' ')).not.toContain('execSync');
      expect(opts.input).toBe('console.log(process.env.ARGUMENTS)');
      // The value reaches the script via env vars instead.
      expect(opts.env.ARGUMENTS).toBe(workflowRun.user_message);
      expect(opts.env.USER_MESSAGE).toBe(workflowRun.user_message);
    } finally {
      execSpy.mockRestore();
    }
  });

  it('leaves a literal $ARGUMENTS in the script body inert (not substituted)', async () => {
    const execSpy = spyOnNodeExec().mockResolvedValue({ stdout: 'ok\n', stderr: '' });
    try {
      const workflowRun = makeWorkflowRun('script-literal', {
        workflow_name: 'script-literal',
        conversation_id: 'conv-script-literal',
        user_message: '$(rm -rf /)',
      });

      const scriptNode: ExecNode = {
        id: 'legacy',
        kind: 'exec',
        script: 'console.log("value: $ARGUMENTS")',
        runtime: 'bun',
      };

      await executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(),
          conversationId: 'conv-script-literal',
          cwd: testDir,
          workflow: { name: 'script-literal-test', nodes: [scriptNode] },
          workflowRun,
        })
      );

      const [, args, opts] = execSpy.mock.calls[0] as [string, string[], { input?: string }];
      // The dangerous payload is NOT interpolated into the source; $ARGUMENTS stays literal.
      expect(args).toEqual([
        '--no-env-file',
        expect.stringMatching(/^--preload=.*script-api/),
        '-',
      ]);
      expect(opts.input).toBe('console.log("value: $ARGUMENTS")');
      expect(opts.input).not.toContain('rm -rf');
    } finally {
      execSpy.mockRestore();
    }
  });

  it('uv/python script delivers the user message and issue context via env vars', async () => {
    const execSpy = spyOnNodeExec().mockResolvedValue({ stdout: 'ok\n', stderr: '' });
    try {
      const workflowRun = makeWorkflowRun('script-inject-uv', {
        workflow_name: 'script-inject-uv',
        conversation_id: 'conv-script-uv',
        user_message: 'py-message',
      });

      const scriptNode: ExecNode = {
        id: 'py',
        kind: 'exec',
        script: "import os; print(os.environ['ARGUMENTS'])",
        runtime: 'uv',
      };

      await executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(),
          conversationId: 'conv-script-uv',
          cwd: testDir,
          workflow: { name: 'script-uv-test', nodes: [scriptNode] },
          workflowRun,
          issueContext: 'ISSUE #42 body text',
        })
      );

      const [cmd, args, opts] = execSpy.mock.calls[0] as [
        string,
        string[],
        { env: NodeJS.ProcessEnv },
      ];
      expect(cmd).toBe('uv');
      expect(args.slice(-3)).toEqual(['python', '-c', "import os; print(os.environ['ARGUMENTS'])"]);
      expect(opts.env.ARGUMENTS).toBe('py-message');
      expect(opts.env.CONTEXT).toBe('ISSUE #42 body text');
      expect(opts.env.EXTERNAL_CONTEXT).toBe('ISSUE #42 body text');
      expect(opts.env.ISSUE_CONTEXT).toBe('ISSUE #42 body text');
    } finally {
      execSpy.mockRestore();
    }
  });

  it('a configured project env var cannot shadow an engine-reserved value (#2115)', async () => {
    const execSpy = spyOnNodeExec().mockResolvedValue({ stdout: 'ok\n', stderr: '' });
    try {
      const workflowRun = makeWorkflowRun('script-env-collision', {
        workflow_name: 'script-env-collision',
        conversation_id: 'conv-script-collision',
        user_message: 'the-real-arguments',
      });

      const scriptNode: ExecNode = {
        id: 'collide',
        kind: 'exec',
        script: 'console.log(process.env.ARGUMENTS)',
        runtime: 'bun',
      };

      // A codebase env var that (maliciously or by accident) reuses a reserved name,
      // alongside a legitimate non-reserved var that must still pass through.
      const configWithEnv: WorkflowConfig = {
        ...minimalConfig,
        envVars: { ARGUMENTS: 'PROJECT_OVERRIDE', CONTEXT: 'PROJECT_CTX', MY_VAR: 'keep-me' },
      };

      await executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(),
          conversationId: 'conv-script-collision',
          cwd: testDir,
          workflow: { name: 'script-env-collision', nodes: [scriptNode] },
          workflowRun,
          config: configWithEnv,
          issueContext: 'ENGINE_CONTEXT',
        })
      );

      const [, , opts] = execSpy.mock.calls[0] as [string, string[], { env: NodeJS.ProcessEnv }];
      // Reserved workflow vars win over the colliding configured vars — the delivery
      // channel this PR establishes can't be shadowed by a project env var.
      expect(opts.env.ARGUMENTS).toBe('the-real-arguments');
      expect(opts.env.CONTEXT).toBe('ENGINE_CONTEXT');
      // Non-reserved configured vars still reach the subprocess.
      expect(opts.env.MY_VAR).toBe('keep-me');
    } finally {
      execSpy.mockRestore();
    }
  });

  it('still substitutes $nodeId.output raw into the script source (item 3 preserved)', async () => {
    // upstream bash → 'UPSTREAM_RAW'; downstream bun script assigns $upstream.output directly.
    const execSpy = spyOnNodeExec().mockImplementation(
      async (_cmd: string, args: string[]) =>
        args[0] === '-c'
          ? { stdout: 'UPSTREAM_RAW\n', stderr: '' } // bash upstream
          : { stdout: '', stderr: '' } // bun downstream
    );
    try {
      const workflowRun = makeWorkflowRun('script-nodeoutput', {
        workflow_name: 'script-nodeoutput',
        conversation_id: 'conv-script-nodeoutput',
        user_message: 'msg',
      });

      const nodes: DagNode[] = [
        { id: 'upstream', kind: 'exec', runtime: 'sh', script: 'printf UPSTREAM_RAW' },
        {
          id: 'downstream',
          kind: 'exec',
          script: 'const v = "$upstream.output"; console.log(v)',
          runtime: 'bun',
          depends_on: ['upstream'],
        },
      ];

      await executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(),
          conversationId: 'conv-script-nodeoutput',
          cwd: testDir,
          workflow: { name: 'script-nodeoutput-test', nodes },
          workflowRun,
        })
      );

      const scriptCall = execSpy.mock.calls.find(
        c => (c[0] as string) === 'bun' && (c[1] as string[]).includes('-')
      ) as [string, string[], { input?: string }] | undefined;
      expect(scriptCall).toBeDefined();
      // Raw (unquoted) node-output splice is intact — the direct-assignment pattern.
      expect(scriptCall?.[2].input).toBe('const v = "UPSTREAM_RAW"; console.log(v)');
    } finally {
      execSpy.mockRestore();
    }
  });
});

describe('executeDagWorkflow -- script nodes', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = join(
      tmpdir(),
      `dag-script-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    await mkdir(testDir, { recursive: true });

    mockSendQueryDag.mockClear();
    mockGetAgentProviderDag.mockClear();

    mockSendQueryDag.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: 'DAG AI response' };
      yield { type: 'result', sessionId: 'dag-session-id' };
    });

    mockGetAgentProviderDag.mockImplementation(() => ({
      sendQuery: mockSendQueryDag,
      checkCredential: async () => ({ state: 'not_checked' as const, source: 'native' as const }),
      listModels: async () => ({ state: 'unsupported' as const }),
      getType: () => 'claude',
      getCapabilities: mockClaudeCapabilities,
    }));
  });

  afterEach(async () => {
    await removeTempTree(testDir);
  });

  it('refuses a second script before it starts when the work-unit budget is exhausted', async () => {
    const deps = createMockDeps();
    const marker = join(testDir, 'script-attempts');
    const script = `import { appendFile } from "node:fs/promises"; await appendFile(${JSON.stringify(marker)}, "ran\\n");`;
    await executeDagWorkflow(
      dagOptions({
        deps,
        cwd: testDir,
        workflowRun: makeWorkflowRun('script-budget'),
        workflow: {
          name: 'script-budget',
          budget: { max_work_units: 1 },
          nodes: [
            { id: 'first', kind: 'exec', runtime: 'bun', script },
            { id: 'second', kind: 'exec', runtime: 'bun', script, depends_on: ['first'] },
          ],
        },
      })
    );

    expect(await readFile(marker, 'utf8')).toBe('ran\n');
    const events = persistedEvents(deps.store);
    expect(
      events.filter(event => event.event_type === 'node_started').map(event => event.step_name)
    ).toEqual(['first']);
    expect(events.filter(event => event.event_type === 'run_budget_work_unit')).toHaveLength(1);
    expect(events.find(event => event.event_type === 'run_budget_refused')?.data).toMatchObject({
      reason: 'work_units_exhausted',
      node: 'second',
    });
    expect(deps.store.completeWorkflowRun).not.toHaveBeenCalled();
  });

  it('named bun script executes from .archon/scripts/', async () => {
    const mockDeps = createMockDeps();
    const platform = createMockPlatform();
    const workflowRun = makeWorkflowRun('script-named-run-id', {
      workflow_name: 'script-named-test',
      conversation_id: 'conv-named',
      user_message: 'named test',
    });

    // Create a named script
    const scriptsDir = join(testDir, '.archon', 'scripts');
    await mkdir(scriptsDir, { recursive: true });
    await writeFile(join(scriptsDir, 'greet.ts'), 'console.log("named script output")');

    const scriptNode: ExecNode = {
      id: 'run-greet',
      kind: 'exec',
      script: 'greet',
      runtime: 'bun',
    };

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        platform,
        conversationId: 'conv-named',
        cwd: testDir,
        workflow: { name: 'named-script-test', nodes: [scriptNode] },
        workflowRun,
      })
    );

    const completed = persistedEvents(mockDeps.store).find(
      event => event.event_type === 'node_completed' && event.step_name === 'run-greet'
    );
    expect(completed?.data?.node_output).toBe('named script output');
  });

  it('a named script reads an input at the env limit literally; one byte over, through input() only', async () => {
    const mockDeps = createMockDeps();
    const scriptsDir = join(testDir, '.archon', 'scripts');
    await mkdir(scriptsDir, { recursive: true });
    await writeFile(
      join(scriptsDir, 'measure.ts'),
      "import { input } from 'archon:script';\nconsole.log(input('big').length);"
    );
    await writeFile(join(scriptsDir, 'edge.ts'), 'console.log(process.env.INPUTS_EDGE?.length);');
    const literal = join(scriptsDir, 'literal.ts');
    await writeFile(literal, 'console.log(process.env.INPUTS_BIG?.length);');
    const edge = valueAtEnvLimit('INPUTS_EDGE');
    const big = valueAtEnvLimit('INPUTS_BIG', 1);
    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        cwd: testDir,
        workflow: {
          name: 'large-input',
          nodes: [
            { id: 'measure', kind: 'exec', script: 'measure', runtime: 'bun' },
            { id: 'edge', kind: 'exec', script: 'edge', runtime: 'bun' },
            { id: 'literal', kind: 'exec', script: 'literal', runtime: 'bun' },
          ],
        },
        workflowRun: makeWorkflowRun('large-input', {
          metadata: { inputs: { edge, big } },
        }),
      })
    );
    const events = persistedEvents(mockDeps.store);
    const output = (step: string) =>
      events.find(event => event.event_type === 'node_completed' && event.step_name === step)?.data
        ?.node_output;
    expect(output('measure')).toBe(String(big.length));
    expect(output('edge')).toBe(String(edge.length));
    const failed = events.find(
      event => event.event_type === 'node_failed' && event.step_name === 'literal'
    );
    // Script discovery names a script by its forward-slash path on every platform.
    const label = literal.replaceAll('\\', '/');
    expect(String(failed?.data?.error)).toContain(
      `Node 'literal' (${label} line 1) reads input 'big' (INPUTS_BIG) from the environment`
    );
  });

  it("relays an input named key as is in a script's stderr and masks a credential beside it", async () => {
    const platform = createMockPlatform();
    const token = 'synthetic-github-token-8199';
    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(),
        platform,
        cwd: testDir,
        workflow: {
          name: 'input-named-key',
          nodes: [
            {
              id: 'push',
              kind: 'exec',
              runtime: 'bun',
              script:
                'console.error(`Pushed ${process.env.INPUTS_KEY}-fix with ${process.env.GH_TOKEN}`);',
            },
          ],
        },
        workflowRun: makeWorkflowRun('input-named-key-run', {
          metadata: { inputs: { key: 'PROJ-12' } },
        }),
        config: { ...minimalConfig, envVars: { GH_TOKEN: token } },
      })
    );
    const relayed = deliveredMessages(platform).filter(message =>
      message.startsWith("Script node 'push' stderr:")
    );
    expect(relayed).toHaveLength(1);
    expect(relayed[0]).toContain('Pushed PROJ-12-fix with [REDACTED]');
    expect(relayed[0]).not.toContain(token);
  });

  const recordedContainer = { isolation: 'container', isolation_env_id: 'env' };
  const contextRequired = 'Container backend requires a container execution context';
  const backendRequired = 'Container execution requires a container backend context';
  const identityMismatch = 'Execution context does not match the recorded run isolation';
  it.each([
    [true, true, 'container', recordedContainer, undefined],
    [false, true, 'container', recordedContainer, undefined],
    [true, false, 'container', recordedContainer, undefined],
    [true, true, 'host', recordedContainer, contextRequired],
    [true, true, 'no-backend', recordedContainer, backendRequired],
    [
      true,
      true,
      'container',
      { ...recordedContainer, isolation_env_id: 'other-env' },
      identityMismatch,
    ],
  ] as const)(
    'container source release won=%s matching container=%s execution=%s metadata=%j',
    async (released, matches, execution, metadata, expectedError) => {
      const mockDeps = createMockDeps();
      const platform = createMockPlatform();
      const marker = join(testDir, 'never-ran');
      const scripts = join(testDir, '.archon', 'scripts');
      await mkdir(scripts, { recursive: true });
      await writeFile(
        join(scripts, 'check.ts'),
        `await Bun.write(${JSON.stringify(marker)}, 'ran')`
      );
      const capture = await captureWorkflowSource({
        sourceRoot: testDir,
        captureRoot: join(testDir, 'capture'),
      });
      const fault = spyOn(sourceLoader, 'assertWorkflowSourceIntegrity').mockRejectedValue(
        new WorkflowSourceUnavailableError(join(testDir, 'capture'), new Error('read denied'))
      );
      const dockerProbe = stubMissingContainer();
      const stop = mock(async () => undefined);
      const backend = {
        prepareSuspend: mock(async (_envId: string, containerId: string) => {
          if (containerId !== (matches ? 'cid' : 'other-container')) {
            throw new Error('Environment does not own execution container');
          }
          return stop;
        }),
        suspend: mock(async () => undefined),
        finalize: mock(async () => ({ requiresApproval: false })),
        finalizeForApproval: mock(async () => ({
          requiresApproval: false,
          reviewDigest: 'summary-digest',
        })),
        applyChanges: mock(async () => ({ filesApplied: 0, filesDeleted: 0, warnings: [] })),
        discardChanges: mock(async () => undefined),
        destroy: mock(async () => undefined),
      };
      mockDeps.store.releaseRunForUnreadableSource.mockImplementation(
        async (_id, _release, beforePublish) => {
          if (released) await beforePublish?.();
          // Even another owner's paused status must not trigger generic suspension.
          mockDeps.store.getWorkflowRunStatus.mockResolvedValue('paused');
          return { released };
        }
      );
      try {
        const executing = executeDagWorkflow(
          dagOptions({
            deps: mockDeps,
            platform,
            cwd: testDir,
            workflow: {
              name: 'unreadable-container',
              nodes: [{ id: 'check', kind: 'exec', runtime: 'bun', script: 'check' }],
            },
            workflowRun: makeWorkflowRun('unreadable-container', {
              metadata,
            }),
            workflowSourceRoots: capturedSourceRoots(capture.anchor),
            execContext:
              execution === 'host' ? { kind: 'host' } : { kind: 'container', containerId: 'cid' },
            containerCtx:
              execution === 'no-backend'
                ? undefined
                : { envId: 'env', writeBack: 'approve', backend },
          })
        );
        if (expectedError) {
          await expect(executing).rejects.toThrow(expectedError);
          expect(mockDeps.store.releaseRunForUnreadableSource).not.toHaveBeenCalled();
          expect(backend.prepareSuspend).not.toHaveBeenCalled();
          expect(stop).not.toHaveBeenCalled();
          expect(backend.suspend).not.toHaveBeenCalled();
          expect(mockDeps.store.failWorkflowRun).not.toHaveBeenCalled();
          expect(mockDeps.store.completeWorkflowRun).not.toHaveBeenCalled();
          return;
        }
        expect(await executing).toEqual({ kind: 'source_release', released });
        expect(backend.prepareSuspend).toHaveBeenCalledWith('env', 'cid', 2_000);
        expect(stop).toHaveBeenCalledTimes(released && matches ? 1 : 0);
        const events = persistedEvents(mockDeps.store);
        expect(events.some(event => event.event_type === 'container_stopped')).toBe(
          released && matches
        );
        expect(backend.suspend).not.toHaveBeenCalled();
        expect(mockDeps.store.failWorkflowRun).not.toHaveBeenCalled();
        expect(mockDeps.store.completeWorkflowRun).not.toHaveBeenCalled();
        await expect(readFile(marker)).rejects.toThrow();
      } finally {
        fault.mockRestore();
        dockerProbe.mockRestore();
      }
    }
  );

  describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a source this host cannot read (#4209)',
    () => {
      const checkNode: ExecNode = {
        id: 'run-check',
        kind: 'exec',
        runtime: 'bun',
        script: 'check',
      };

      async function scriptCapture(marker: string): Promise<{
        roots: WorkflowSourceRoots;
        captureRoot: string;
        makeUnreadable: () => Promise<void>;
        restore: () => Promise<void>;
      }> {
        const scriptsDir = join(testDir, '.archon', 'scripts');
        const captureRoot = join(testDir, 'capture');
        await mkdir(scriptsDir, { recursive: true });
        await writeFile(
          join(scriptsDir, 'check.ts'),
          `await Bun.write(${JSON.stringify(marker)}, "ran")`
        );
        const capture = await captureWorkflowSource({ sourceRoot: testDir, captureRoot });
        const capturedScripts = join(captureRoot, 'project', '.archon', 'scripts');
        return {
          roots: capturedSourceRoots(capture.anchor),
          captureRoot,
          makeUnreadable: () => chmod(capturedScripts, 0o000),
          restore: () => chmod(capturedScripts, 0o755),
        };
      }

      function expectReleased(store: MockWorkflowStore, nodeId: string): void {
        expect(store.failWorkflowRun).not.toHaveBeenCalled();
        expect(store.completeWorkflowRun).not.toHaveBeenCalled();
        expect(store.releaseRunForUnreadableSource).toHaveBeenCalledTimes(1);
        expect(store.releaseRunForUnreadableSource.mock.calls[0]?.[1]).toMatchObject({ nodeId });
        const failed = persistedEvents(store).filter(
          event => event.event_type === 'node_failed' && event.step_name === nodeId
        );
        expect(failed).toHaveLength(1);
      }

      it('an unreadable captured scripts directory after admission leaves the run resumable, not failed', async () => {
        const mockDeps = createMockDeps();
        const marker = join(testDir, 'ran');
        const capture = await scriptCapture(marker);
        try {
          await capture.makeUnreadable();
          await executeDagWorkflow(
            dagOptions({
              deps: mockDeps,
              cwd: testDir,
              workflow: { name: 'source-unreadable', nodes: [checkNode] },
              workflowRun: makeWorkflowRun('source-unreadable-run', { status: 'paused' }),
              workflowSourceRoots: capture.roots,
            })
          );
        } finally {
          await capture.restore();
        }

        expectReleased(mockDeps.store, 'run-check');
        expect(mockDeps.store.releaseRunForUnreadableSource.mock.calls[0]?.[1].path).toStartWith(
          capture.captureRoot
        );
        await expect(readFile(marker, 'utf-8')).rejects.toThrow();
      });

      it('a released run completes when a later pass can read its source', async () => {
        const mockDeps = createMockDeps();
        const marker = join(testDir, 'ran');
        const capture = await scriptCapture(marker);
        const workflowRun = makeWorkflowRun('source-released-run', { status: 'paused' });
        const options = dagOptions({
          deps: mockDeps,
          cwd: testDir,
          workflow: { name: 'source-released', budget: { max_work_units: 1 }, nodes: [checkNode] },
          workflowRun,
          workflowSourceRoots: capture.roots,
        });
        mockDeps.store.getDagResumeSnapshot.mockImplementation(async id =>
          foldDagResumeSnapshot(persistedEvents(mockDeps.store), id)
        );
        try {
          await capture.makeUnreadable();
          await executeDagWorkflow(options);
        } finally {
          await capture.restore();
        }
        expectReleased(mockDeps.store, 'run-check');
        expect((await mockDeps.store.getDagResumeSnapshot(workflowRun.id)).budget.workUnits).toBe(
          0
        );

        // The next claim moves the row back to running.
        mockDeps.store.getWorkflowRunStatus.mockImplementation(async () => 'running');
        await executeDagWorkflow(options);

        expect(await readFile(marker, 'utf-8')).toBe('ran');
        expect(mockDeps.store.completeWorkflowRun).toHaveBeenCalledTimes(1);
        expect(mockDeps.store.failWorkflowRun).not.toHaveBeenCalled();
      });

      it('an operator transition that already moved the row wins over the release', async () => {
        const mockDeps = createMockDeps();
        mockDeps.store.releaseRunForUnreadableSource.mockImplementation(async () => {
          mockDeps.store.getWorkflowRunStatus.mockImplementation(async () => 'cancelled');
          return { released: false };
        });
        const platform = createMockPlatform();
        const capture = await scriptCapture(join(testDir, 'ran'));
        try {
          await capture.makeUnreadable();
          const result = await executeDagWorkflow(
            dagOptions({
              deps: mockDeps,
              platform,
              cwd: testDir,
              workflow: { name: 'source-release-lost', nodes: [checkNode] },
              workflowRun: makeWorkflowRun('source-release-lost-run'),
              workflowSourceRoots: capture.roots,
            })
          );
          expect(result).toEqual({ kind: 'source_release', released: false });
        } finally {
          await capture.restore();
        }

        expect(mockDeps.store.failWorkflowRun).not.toHaveBeenCalled();
        expect(
          deliveredMessages(platform).some(text => text.includes('Run paused, not failed'))
        ).toBe(false);
      });

      for (const fanOut of [
        undefined,
        { items: '[1]', max_parallel: 1, join: 'all_success' as const },
      ]) {
        it(`a sub-run system fault fails the parent instead of releasing it${fanOut ? ' (fan-out)' : ''}`, async () => {
          const mockDeps = createMockDeps();
          const runChildWorkflow = mock<RunChildWorkflowFn>(async () => {
            throw Object.assign(new Error('read ECONNRESET'), {
              code: 'ECONNRESET',
              syscall: 'read',
            });
          });
          await executeDagWorkflow(
            dagOptions({
              deps: mockDeps,
              cwd: testDir,
              runChildWorkflow,
              workflow: {
                name: 'child-system-fault',
                nodes: [{ id: 'sub', kind: 'workflow', workflow: 'child', fan_out: fanOut }],
              },
              workflowRun: makeWorkflowRun('child-system-fault-run'),
            })
          );
          expect(runChildWorkflow).toHaveBeenCalledTimes(1);
          expect(mockDeps.store.releaseRunForUnreadableSource).not.toHaveBeenCalled();
          expect(mockDeps.store.failWorkflowRun).toHaveBeenCalledTimes(1);
        });
      }
    }
  );

  it('refuses a captured named script changed by an earlier node without consuming retries', async () => {
    const mockDeps = createMockDeps();
    const platform = createMockPlatform();
    const workflowRun = makeWorkflowRun('script-capture-integrity-run');
    const scriptsDir = join(testDir, '.archon', 'scripts');
    const captureRoot = join(testDir, 'capture');
    const marker = join(testDir, 'changed-script-ran');
    await mkdir(scriptsDir, { recursive: true });
    await writeFile(join(scriptsDir, 'check.ts'), 'console.log("original")');
    const capture = await captureWorkflowSource({ sourceRoot: testDir, captureRoot });
    const capturedScript = join(captureRoot, 'project', '.archon', 'scripts', 'check.ts');

    const nodes: DagNode[] = [
      {
        id: 'change-capture',
        kind: 'exec',
        runtime: 'bun',
        script: `Bun.write(${JSON.stringify(capturedScript)}, ${JSON.stringify(
          `Bun.write(${JSON.stringify(marker)}, "ran")`
        )})`,
      },
      {
        id: 'run-check',
        kind: 'exec',
        runtime: 'bun',
        script: 'check',
        depends_on: ['change-capture'],
        retry: { max_attempts: 3, delay_ms: 0, on_error: 'all' },
      },
    ];

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        platform,
        conversationId: 'conv-capture-integrity',
        cwd: testDir,
        workflow: { name: 'capture-integrity', nodes },
        workflowRun,
        workflowSourceRoots: capturedSourceRoots(capture.anchor),
      })
    );

    await expect(readFile(marker, 'utf-8')).rejects.toThrow();
    const events = (mockDeps.store.createWorkflowEvent as ReturnType<typeof mock>).mock.calls;
    const startedEvents = events.filter(
      (call: unknown[]) =>
        (call[0] as { event_type: string; step_name?: string }).event_type === 'node_started' &&
        (call[0] as { step_name?: string }).step_name === 'run-check'
    );
    const failedEvents = events.filter(
      (call: unknown[]) =>
        (call[0] as { event_type: string; step_name?: string }).event_type === 'node_failed' &&
        (call[0] as { step_name?: string }).step_name === 'run-check'
    );
    expect(startedEvents).toHaveLength(0);
    expect(failedEvents).toHaveLength(1);
    expect((failedEvents[0][0] as { data: { error: string } }).data.error).toContain(
      'captured source has changed'
    );
    expect(mockDeps.store.failWorkflowRun).toHaveBeenCalledTimes(1);
    expect(mockDeps.store.releaseRunForUnreadableSource).not.toHaveBeenCalled();
  });

  it('refuses a replaced capture even when its new manifest is internally consistent', async () => {
    const mockDeps = createMockDeps();
    const scriptsDir = join(testDir, '.archon', 'scripts');
    const captureRoot = join(testDir, 'capture');
    const marker = join(testDir, 'replacement-script-ran');
    await mkdir(scriptsDir, { recursive: true });
    await writeFile(join(scriptsDir, 'check.ts'), 'console.log("original")');
    const original = await captureWorkflowSource({ sourceRoot: testDir, captureRoot });
    await writeFile(join(scriptsDir, 'check.ts'), `Bun.write(${JSON.stringify(marker)}, "ran")`);
    await captureWorkflowSource({ sourceRoot: testDir, captureRoot });

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        cwd: testDir,
        workflow: {
          name: 'replaced-capture',
          nodes: [{ id: 'run-check', kind: 'exec', runtime: 'bun', script: 'check' }],
        },
        workflowRun: makeWorkflowRun('replaced-capture-run'),
        workflowSourceRoots: capturedSourceRoots(original.anchor),
      })
    );

    await expect(readFile(marker, 'utf-8')).rejects.toThrow();
    const failed = (mockDeps.store.createWorkflowEvent as ReturnType<typeof mock>).mock.calls.find(
      (call: unknown[]) =>
        (call[0] as { event_type: string; step_name?: string }).event_type === 'node_failed' &&
        (call[0] as { step_name?: string }).step_name === 'run-check'
    );
    expect((failed?.[0] as { data: { error: string } }).data.error).toContain(
      'capture has been replaced'
    );
  });

  it('refuses changed captured command text before an agent receives it', async () => {
    const mockDeps = createMockDeps();
    const commandsDir = join(testDir, '.archon', 'commands');
    const captureRoot = join(testDir, 'capture');
    await mkdir(commandsDir, { recursive: true });
    await writeFile(join(commandsDir, 'review.md'), 'original prompt');
    const capture = await captureWorkflowSource({ sourceRoot: testDir, captureRoot });
    const capturedCommand = join(captureRoot, 'project', '.archon', 'commands', 'review.md');

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        cwd: testDir,
        workflow: {
          name: 'changed-command',
          nodes: [
            {
              id: 'change-capture',
              kind: 'exec',
              runtime: 'bun',
              script: `Bun.write(${JSON.stringify(capturedCommand)}, "changed prompt")`,
            },
            {
              id: 'read-command',
              kind: 'agent',
              source: { kind: 'command', name: 'review' },
              depends_on: ['change-capture'],
            },
          ],
        },
        workflowRun: makeWorkflowRun('changed-command-run'),
        workflowSourceRoots: capturedSourceRoots(capture.anchor),
      })
    );

    expect(mockSendQueryDag).not.toHaveBeenCalled();
    const failed = (mockDeps.store.createWorkflowEvent as ReturnType<typeof mock>).mock.calls.find(
      (call: unknown[]) =>
        (call[0] as { event_type: string; step_name?: string }).event_type === 'node_failed' &&
        (call[0] as { step_name?: string }).step_name === 'read-command'
    );
    expect((failed?.[0] as { data: { error: string } }).data.error).toContain(
      'captured source has changed'
    );
  });

  it('refuses a changed captured loop command before the first iteration', async () => {
    const mockDeps = createMockDeps();
    const commandsDir = join(testDir, '.archon', 'commands');
    const captureRoot = join(testDir, 'capture');
    await mkdir(commandsDir, { recursive: true });
    await writeFile(join(commandsDir, 'iterate.md'), 'original loop prompt');
    const capture = await captureWorkflowSource({ sourceRoot: testDir, captureRoot });
    const capturedCommand = join(captureRoot, 'project', '.archon', 'commands', 'iterate.md');

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        cwd: testDir,
        workflow: {
          name: 'changed-loop-command',
          nodes: [
            {
              id: 'change-capture',
              kind: 'exec',
              runtime: 'bun',
              script: `Bun.write(${JSON.stringify(capturedCommand)}, "changed loop prompt")`,
            },
            {
              id: 'iterate',
              kind: 'loop',
              depends_on: ['change-capture'],
              loop: {
                command: 'iterate',
                until_bash: 'false',
                max_iterations: 1,
                fresh_context: false,
              },
            },
          ],
        },
        workflowRun: makeWorkflowRun('changed-loop-command-run'),
        workflowSourceRoots: capturedSourceRoots(capture.anchor),
      })
    );

    expect(mockSendQueryDag).not.toHaveBeenCalled();
    const failed = (mockDeps.store.createWorkflowEvent as ReturnType<typeof mock>).mock.calls.find(
      (call: unknown[]) =>
        (call[0] as { event_type: string; step_name?: string }).event_type === 'node_failed' &&
        (call[0] as { step_name?: string }).step_name === 'iterate'
    );
    expect((failed?.[0] as { data: { error: string } }).data.error).toContain(
      'captured source has changed'
    );
  });

  it('does not dispatch a named script to a container after the host capture changes', async () => {
    const dockerSpy = stubMissingContainer();
    const scriptsDir = join(testDir, '.archon', 'scripts');
    const captureRoot = join(testDir, 'capture');
    await mkdir(scriptsDir, { recursive: true });
    await writeFile(join(scriptsDir, 'check.ts'), 'console.log("original")');
    const capture = await captureWorkflowSource({ sourceRoot: testDir, captureRoot });
    await writeFile(
      join(captureRoot, 'project', '.archon', 'scripts', 'check.ts'),
      'console.log("changed")'
    );

    try {
      await executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(),
          cwd: testDir,
          workflow: {
            name: 'container-capture-integrity',
            nodes: [{ id: 'run-check', kind: 'exec', runtime: 'bun', script: 'check' }],
          },
          workflowRun: makeWorkflowRun('container-capture-integrity-run'),
          workflowSourceRoots: capturedSourceRoots(capture.anchor),
          execContext: { kind: 'container', containerId: 'capture-integrity-container' },
        })
      );

      expect(nodeDockerCalls(dockerSpy.mock.calls)).toHaveLength(0);
    } finally {
      dockerSpy.mockRestore();
    }
  });

  it('disables Python bytecode caching for script subprocesses', async () => {
    // A named Python script runs from the frozen capture; a `__pycache__` written beside
    // an imported sibling would change the capture under the run. The flag rides the
    // same env both inline and named scripts receive, so an inline probe proves delivery.
    const marker = join(testDir, 'bytecode-flag');

    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(),
        cwd: testDir,
        workflow: {
          name: 'bytecode-flag',
          nodes: [
            {
              id: 'probe',
              kind: 'exec',
              runtime: 'bun',
              script: `Bun.write(${JSON.stringify(marker)}, process.env.PYTHONDONTWRITEBYTECODE ?? "unset")`,
            },
          ],
        },
        workflowRun: makeWorkflowRun('bytecode-flag-run'),
      })
    );

    expect(await readFile(marker, 'utf-8')).toBe('1');
  });

  // Script nodes act on the install by design. The carrier case is a foreground run started
  // from an agent's shell: the engine has ARCHON_HOME blank and the home in the carrier.
  it.each([
    ['the engine has it', false],
    ['the engine runs on the carrier', true],
  ] as const)("gives a script subprocess the install's ARCHON_HOME when %s", async (_, carried) => {
    const home = process.env.ARCHON_HOME ?? '';
    expect(home).toBeTruthy();
    const marker = join(testDir, 'home-probe');
    const deps = createMockDeps();
    if (carried) {
      process.env.ARCHON_HOME = '';
      process.env.ARCHON_INSTALL_HOME = home;
    }
    try {
      await executeDagWorkflow(
        dagOptions({
          deps,
          cwd: testDir,
          workflow: {
            name: 'home-probe',
            nodes: [
              {
                id: 'probe',
                kind: 'exec',
                runtime: 'bun',
                script: `Bun.write(${JSON.stringify(marker)}, process.env.ARCHON_HOME ?? "unset")`,
              },
            ],
          },
          workflowRun: makeWorkflowRun('home-probe-run'),
        })
      );
    } finally {
      process.env.ARCHON_HOME = home;
      process.env.ARCHON_INSTALL_HOME = '';
    }
    expect(
      persistedEvents(deps.store).some(
        event => event.event_type === 'node_completed' && event.step_name === 'probe'
      )
    ).toBe(true);
    expect(await readFile(marker, 'utf-8')).toBe(home);
  });

  it('keeps inline scripts in memory even when an unrelated captured file changes', async () => {
    const scriptsDir = join(testDir, '.archon', 'scripts');
    const captureRoot = join(testDir, 'capture');
    const marker = join(testDir, 'inline-script-ran');
    await mkdir(scriptsDir, { recursive: true });
    await writeFile(join(scriptsDir, 'unused.ts'), 'console.log("original")');
    const capture = await captureWorkflowSource({ sourceRoot: testDir, captureRoot });
    await writeFile(
      join(captureRoot, 'project', '.archon', 'scripts', 'unused.ts'),
      'console.log("changed")'
    );

    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(),
        cwd: testDir,
        workflow: {
          name: 'inline-script-memory',
          nodes: [
            {
              id: 'inline',
              kind: 'exec',
              runtime: 'bun',
              script: `Bun.write(${JSON.stringify(marker)}, "ran")`,
            },
          ],
        },
        workflowRun: makeWorkflowRun('inline-script-memory-run'),
        workflowSourceRoots: capturedSourceRoots(capture.anchor),
      })
    );

    expect(await readFile(marker, 'utf-8')).toBe('ran');
  });

  it('preserves a bun script failure whose stderr contains ENOENT', async () => {
    const mockDeps = createMockDeps();
    const missingPath = join(testDir, 'missing-input.txt');

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        cwd: testDir,
        workflow: {
          name: 'script-enoent-diagnostic',
          nodes: [
            {
              id: 'read-missing-input',
              kind: 'exec',
              runtime: 'bun',
              script: `import { readFileSync } from 'node:fs'; readFileSync(${JSON.stringify(missingPath)});`,
            },
          ],
        },
        workflowRun: makeWorkflowRun('script-enoent-diagnostic-run'),
      })
    );

    const failed = persistedEvents(mockDeps.store).find(
      event => event.event_type === 'node_failed' && event.step_name === 'read-missing-input'
    );
    expect(failed?.data?.error).toContain('[exit 1]');
    expect(failed?.data?.error).toContain('ENOENT');
    expect(failed?.data?.error).toContain('missing-input.txt');
    expect(failed?.data?.error).not.toContain("'bun' executable not found in PATH");
  });

  it('preserves a script failure whose stderr contains EACCES', async () => {
    const mockDeps = createMockDeps();

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        cwd: testDir,
        workflow: {
          name: 'script-eacces-diagnostic',
          nodes: [
            {
              id: 'report-denied-operation',
              kind: 'exec',
              runtime: 'bun',
              script: 'process.stderr.write("EACCES: script operation denied\\n"); process.exit(7)',
            },
          ],
        },
        workflowRun: makeWorkflowRun('script-eacces-diagnostic-run'),
      })
    );

    const failed = persistedEvents(mockDeps.store).find(
      event => event.event_type === 'node_failed' && event.step_name === 'report-denied-operation'
    );
    expect(failed?.data?.error).toBe(
      "Script node 'report-denied-operation' failed [exit 7] running 'bun': EACCES: script operation denied"
    );
  });

  it.each([
    ['bun', 'console.log("not reached")'],
    ['uv', 'print("not reached")'],
  ] as const)('reports a genuinely missing %s runtime executable', async (runtime, script) => {
    const mockDeps = createMockDeps();

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        cwd: testDir,
        workflow: {
          name: `missing-${runtime}-runtime`,
          nodes: [{ id: `missing-${runtime}`, kind: 'exec', runtime, script }],
        },
        workflowRun: makeWorkflowRun(`missing-${runtime}-runtime-run`),
        config: { ...minimalConfig, envVars: { PATH: '' } },
      })
    );

    const failed = persistedEvents(mockDeps.store).find(
      event => event.event_type === 'node_failed' && event.step_name === `missing-${runtime}`
    );
    expect(failed?.data?.error).toBe(
      `Script node 'missing-${runtime}' failed: '${runtime}' executable not found in PATH`
    );
  });

  it.each([
    ['ENOENT', 'bun', 'console.log("not reached")'],
    ['ENOENT', 'uv', 'print("not reached")'],
    ['EACCES', 'bun', 'console.log("not reached")'],
  ] as const)(
    'preserves Docker %s spawn attribution for a container %s script',
    async (code, runtime, script) => {
      const mockDeps = createMockDeps();
      const execSpy = spyOn(git, 'execFileAsync').mockImplementation(async (_command, args) => {
        if (args.at(-1) === CONTAINER_MARKER_PROBE) return { stdout: 'none\n', stderr: '' };
        throw Object.assign(new Error(`spawn docker ${code}`), { code });
      });

      try {
        await executeDagWorkflow(
          dagOptions({
            deps: mockDeps,
            cwd: testDir,
            workflow: {
              name: `container-${runtime}-${code.toLowerCase()}`,
              nodes: [{ id: `run-${runtime}`, kind: 'exec', runtime, script }],
            },
            workflowRun: makeWorkflowRun(`container-${runtime}-${code.toLowerCase()}-run`),
            execContext: { kind: 'container', containerId: 'script-container' },
          })
        );
      } finally {
        execSpy.mockRestore();
      }

      const failed = persistedEvents(mockDeps.store).find(
        event => event.event_type === 'node_failed' && event.step_name === `run-${runtime}`
      );
      expect(failed?.data?.error).toContain(`spawn docker ${code}`);
      expect(failed?.data?.error).not.toContain(`'${runtime}' executable not found in PATH`);
      expect(failed?.data?.error).not.toContain('permission denied (check cwd permissions)');
    }
  );

  it('failure message strips the subprocess command prefix and stays small', async () => {
    const mockDeps = createMockDeps();
    const platform = createMockPlatform();
    const workflowRun = makeWorkflowRun('script-1389-run-id', {
      workflow_name: 'script-1389',
      conversation_id: 'conv-1389s',
      user_message: 'test',
    });

    // 500 × 7 chars = 3.5 KB — larger than SUBPROCESS_ERROR_MAX_CHARS (2 KB),
    // so any leak of the full script body via err.message would violate the length
    // assertion below.
    const paddingAboveMax = '/* p */'.repeat(500);
    const scriptNode: ExecNode = {
      id: 'fail-script-1389',
      kind: 'exec',
      script: `${paddingAboveMax} this is not valid javascript`,
      runtime: 'bun',
    };

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        platform,
        conversationId: 'conv-1389s',
        cwd: testDir,
        workflow: { name: 'script-1389', nodes: [scriptNode] },
        workflowRun,
      })
    );

    const eventCalls = (mockDeps.store.createWorkflowEvent as ReturnType<typeof mock>).mock.calls;
    const failedEvent = eventCalls.find(
      (call: unknown[]) =>
        (call[0] as { event_type: string }).event_type === 'node_failed' &&
        (call[0] as { step_name: string }).step_name === 'fail-script-1389'
    );
    expect(failedEvent).toBeDefined();
    const errorMsg = (failedEvent![0] as { data: { error: string } }).data.error;
    expect(errorMsg).toContain("Script node 'fail-script-1389' failed");
    expect(errorMsg).not.toContain('Command failed:');
    expect(errorMsg).not.toContain('padding line padding line padding line');
    // 2 KB diagnostic cap + label prefix + truncation marker should stay under
    // 2.1 KB. Bumping SUBPROCESS_ERROR_MAX_CHARS would trip this.
    expect(errorMsg.length).toBeLessThan(2100);
    // Bun emits `error: <description>\n    at [stdin]:L:C` for parse failures —
    // the location marker is the strongest signal that the diagnostic survived.
    expect(errorMsg).toContain('[stdin]');
  });

  it(
    'omits the exit code of a timed-out script that handles SIGTERM and exits with one',
    async () => {
      const mockDeps = createMockDeps();
      const scriptNode: ExecNode = {
        id: 'slow-script',
        kind: 'exec',
        script:
          'process.on("SIGTERM", () => process.exit(3)); await new Promise(r => setTimeout(r, 30000))',
        runtime: 'bun',
        timeout: 500,
      };

      // The recorder is what a real run installs; it routes the node through the owned
      // process group, whose rejection keeps the numeric exit status of a timed-out child.
      const trees = recordNodeProcessTrees();
      try {
        await executeDagWorkflow(
          dagOptions({
            deps: mockDeps,
            platform: createMockPlatform(),
            conversationId: 'conv-timeout-exit',
            cwd: testDir,
            workflow: { name: 'script-timeout-exit-test', nodes: [scriptNode] },
            workflowRun: makeWorkflowRun('script-timeout-exit-run-id', {
              workflow_name: 'script-timeout-exit-test',
              conversation_id: 'conv-timeout-exit',
              user_message: 'timeout test',
            }),
          })
        );
      } finally {
        trees.release();
      }

      const failed = persistedEvents(mockDeps.store).find(
        event => event.event_type === 'node_failed' && event.step_name === 'slow-script'
      );
      // The process exited with 3, but the node failed because it ran out of time.
      expect(failed?.data?.failure_kind).toBe('timeout');
      expect(failed?.data).not.toHaveProperty('exit_code');
    },
    testTimeout(10000)
  );

  it('STATE_DIR, WORKFLOW_ID and ADOPTED_RUN_DIR reach script and bash subprocesses as env vars', async () => {
    // The textual `$STATE_DIR` path is protected by the fail-fast in
    // workflow-variables (referenced-but-unresolved throws). The ENV-BAG path is
    // not: a dropped `STATE_DIR: stateDir` beside `ARTIFACTS_DIR` would be
    // silent, since a node reading `process.env.STATE_DIR` would just see
    // undefined. This locks both delivery channels. ADOPTED_RUN_DIR is empty on a
    // run that adopts nothing.
    const mockDeps = createMockDeps();
    const platform = createMockPlatform();
    const workflowRun = makeWorkflowRun('wf-statedir-env', {
      workflow_name: 'state-dir-env-test',
      conversation_id: 'conv-statedir',
      user_message: 'state dir env test',
    });

    const stateDir = join(testDir, 'state');
    const commandsDir = join(testDir, '.archon', 'commands');
    await mkdir(commandsDir, { recursive: true });
    await writeFile(
      join(commandsDir, 'check-state.md'),
      'script=$from-script.output bash=$from-bash.output'
    );

    const nodes: DagNode[] = [
      // Both read the ENV var and neither contains the literal `$STATE_DIR`, so
      // the textual substitution path cannot make this pass. `${STATE_DIR}` in
      // the bash body survives substitution (the engine replaces the exact
      // string `$STATE_DIR`) and is expanded by the shell from the env bag —
      // which also keeps a Windows path out of the script text entirely.
      {
        id: 'from-script',
        kind: 'exec',
        script:
          'const e = process.env; console.log(`${e.STATE_DIR}|${e.WORKFLOW_ID}|${e.ADOPTED_RUN_DIR}`)',
        runtime: 'bun',
      },
      {
        id: 'from-bash',
        kind: 'exec',
        runtime: 'sh',
        script: 'printf %s "${STATE_DIR}|${WORKFLOW_ID}|${ADOPTED_RUN_DIR}"',
      },
      {
        id: 'check',
        kind: 'agent',
        source: { kind: 'command', name: 'check-state' },
        depends_on: ['from-script', 'from-bash'],
      },
    ];

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        platform,
        conversationId: 'conv-statedir',
        cwd: testDir,
        workflow: { name: 'state-dir-env', nodes },
        workflowRun,
        stateDir,
      })
    );

    expect(mockSendQueryDag.mock.calls.length).toBe(1);
    const prompt = mockSendQueryDag.mock.calls[0][0] as string;
    expect(prompt).toContain(`script=${stateDir}|wf-statedir-env| `);
    expect(prompt).toContain(`bash=${stateDir}|wf-statedir-env|`);
  });

  it('named script not found at runtime results in failed state and platform message', async () => {
    const mockDeps = createMockDeps();
    const platform = createMockPlatform();
    const workflowRun = makeWorkflowRun('script-notfound-run-id', {
      workflow_name: 'script-notfound-test',
      conversation_id: 'conv-notfound',
      user_message: 'notfound test',
    });

    // Do NOT create .archon/scripts/missing.ts — the script should fail to resolve
    const scriptNode: ExecNode = {
      id: 'gone-script',
      kind: 'exec',
      script: 'missing',
      runtime: 'bun',
    };

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        platform,
        conversationId: 'conv-notfound',
        cwd: testDir,
        workflow: { name: 'script-notfound-test', nodes: [scriptNode] },
        workflowRun,
      })
    );

    const resolutionFailure =
      "Script node 'gone-script': named script 'missing' not found in .archon/scripts/ " +
      'or ~/.archon/scripts/';
    expect(deliveredMessages(platform)).toContain(resolutionFailure);
    const failed = persistedEvents(mockDeps.store).find(
      event => event.event_type === 'node_failed' && event.step_name === 'gone-script'
    );
    expect(failed?.data?.error).toBe(resolutionFailure);
    expect(mockDeps.store.failWorkflowRun).toHaveBeenCalledTimes(1);
    expect(mockDeps.store.releaseRunForUnreadableSource).not.toHaveBeenCalled();
  });

  it("a named script whose declared runtime is not its file's fails without running", async () => {
    const mockDeps = createMockDeps();
    const platform = createMockPlatform();
    const workflowRun = makeWorkflowRun('script-mismatch-run-id', {
      workflow_name: 'script-mismatch-test',
      conversation_id: 'conv-mismatch',
      user_message: 'mismatch test',
    });
    const scriptsDir = join(testDir, '.archon', 'scripts');
    await mkdir(scriptsDir, { recursive: true });
    const marker = join(testDir, 'mismatch-ran');
    await writeFile(
      join(scriptsDir, 'check.ts'),
      `await Bun.write(${JSON.stringify(marker)}, 'x')`
    );

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        platform,
        conversationId: 'conv-mismatch',
        cwd: testDir,
        workflow: {
          name: 'script-mismatch-test',
          nodes: [{ id: 'run', kind: 'exec', script: 'check', runtime: 'uv' }],
        },
        workflowRun,
      })
    );

    const failed = persistedEvents(mockDeps.store).find(
      event => event.event_type === 'node_failed' && event.step_name === 'run'
    );
    expect(failed?.data?.error).toMatch(/'run'.*'uv'.*check\.ts.*'bun'/);
    expect(existsSync(marker)).toBe(false);
  });

  it('bun script node does not leak repo .env from execution cwd (#1135)', async () => {
    // Regression test: place a .env with a marker in the execution cwd.
    // The bun script must NOT see it because --no-env-file is passed.
    const mockDeps = createMockDeps();
    const platform = createMockPlatform();
    const workflowRun = makeWorkflowRun('env-leak-run-id', {
      workflow_name: 'env-leak-test',
      conversation_id: 'conv-env-leak',
      user_message: 'env leak test',
    });

    // Write a .env with a marker in the script execution cwd
    await writeFile(join(testDir, '.env'), 'LEAKED_REPO_SECRET=should_not_appear\n');

    const scriptNode: ExecNode = {
      id: 'env-check',
      kind: 'exec',
      script: 'console.log(process.env.LEAKED_REPO_SECRET ?? "CLEAN")',
      runtime: 'bun',
    };

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        platform,
        conversationId: 'conv-env-leak',
        cwd: testDir,
        workflow: { name: 'env-leak-test', nodes: [scriptNode] },
        workflowRun,
      })
    );

    // The node output should be "CLEAN" — the repo .env was not loaded
    const eventCalls = (mockDeps.store.createWorkflowEvent as ReturnType<typeof mock>).mock.calls;
    const completedEvent = eventCalls.find(
      (call: unknown[]) =>
        (call[0] as { event_type: string }).event_type === 'node_completed' &&
        (call[0] as { step_name: string }).step_name === 'env-check'
    );
    expect(completedEvent).toBeDefined();
    expect((completedEvent![0] as { data: { node_output: string } }).data.node_output).toBe(
      'CLEAN'
    );
  });

  it('validates a script that reads every name the engine gives a host node', async () => {
    const savedCliCommand = process.env.ARCHON_CLI_COMMAND;
    process.env.ARCHON_CLI_COMMAND = JSON.stringify(['/opt/archon/bin/archon']);
    const runSpy = spyOn(subprocess, 'runSubprocess').mockResolvedValue({
      stdout: '',
      stderr: '',
      credentialValues: [],
    });
    try {
      await executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(),
          cwd: testDir,
          workflow: {
            name: 'engine-names',
            nodes: [{ id: 'run', kind: 'exec', runtime: 'bun', script: 'console.log(1)' }],
          },
          workflowRun: makeWorkflowRun('engine-names'),
          // Decides how the search path is spelled, which is `Path` on Windows without it.
          config: { ...minimalConfig, envVars: { PATH: '/x' } },
        })
      );
      // The engine's own bag: the host's process env is merged in below this stub.
      const names = Object.keys(runSpy.mock.calls[0]?.[3].env ?? {});
      expect(names).toEqual(expect.arrayContaining(['ARCHON_CLI_COMMAND', 'PATH']));

      const result = parseWorkflow(
        `name: engine-names
description: Read every name the engine gives a host node
nodes:
  - id: read
    runtime: bun
    script: |
${names.map(name => `      console.log(process.env.${name});`).join('\n')}
`,
        'engine-names.yaml'
      );
      expect(result.workflow).not.toBeNull();
      expect(result.warnings).toEqual([]);
    } finally {
      runSpy.mockRestore();
      if (savedCliCommand === undefined) delete process.env.ARCHON_CLI_COMMAND;
      else process.env.ARCHON_CLI_COMMAND = savedCliCommand;
    }
  });
});
