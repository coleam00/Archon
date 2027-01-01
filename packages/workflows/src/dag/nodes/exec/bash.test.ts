// @archon-test-isolated
import { describe, it, expect, beforeEach, afterEach, mock, spyOn } from 'bun:test';
import { mkdir, writeFile, readFile, readdir } from 'fs/promises';
import { removeTempTree } from '@archon/paths/test-utils';
import * as subprocess from '../../../subprocess';
import { recordNodeProcessTrees } from '../../../subprocess';
import { delimiter, join, resolve } from 'path';
import { installArchonCliShim, publishArchonCliCommand } from '@archon/paths/cli-command';
import { envPath } from '@archon/paths/env-path';
import { tmpdir } from 'os';
import type { SendQueryOptions } from '@archon/provider-contract';
import * as git from '@archon/git';
import {
  createMockStore,
  mockClaudeCapabilities,
  mockSendQueryDag,
  mockGetAgentProviderDag,
  createMockDeps,
  createMockPlatform,
  persistedEvents,
  minimalConfig,
  type TestWorkflowDefinition,
  stubMissingContainer,
  spyOnNodeExec,
  dagOptions,
  makeWorkflowRun,
  valueAtEnvLimit,
  nodeExecCalls,
} from '../../test-utils';
import { executeDagWorkflow } from '../../../dag-executor';
import type { DagNode, ExecNode } from '../../../schemas';
import { bashInvocation } from '../../../bash-invocation';
import { CONTAINER_MARKER_PROBE } from '../../../checkout-observation';

describe('executeDagWorkflow -- bash nodes', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = join(tmpdir(), `dag-bash-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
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

  it.each([
    { label: 'ASCII', values: Array.from({ length: 5 }, () => 'x'.repeat(32_000)) },
    { label: 'multibyte', values: Array.from({ length: 2 }, () => '€'.repeat(32_000)) },
    { label: 'quoted content', values: ["apostrophe' backslash\\ $() `hi`; *\nembedded\n\n"] },
  ])('delivers aggregate inline $label references exactly', async ({ values }) => {
    const artifactsDir = join(testDir, 'artifacts');
    const deps = createMockDeps();
    const producers: DagNode[] = values.map((_, index) => ({
      id: `p${index}`,
      kind: 'agent',
      source: { kind: 'inline', prompt: 'produce' },
    }));
    const priorCompletedNodes = new Map(values.map((output, index) => [`p${index}`, { output }]));
    await executeDagWorkflow(
      dagOptions({
        deps,
        cwd: testDir,
        artifactsDir,
        workflowRun: makeWorkflowRun('aggregate-inline'),
        priorCompletedNodes,
        workflow: {
          name: 'aggregate-inline',
          nodes: [
            ...producers,
            {
              id: 'consume',
              kind: 'exec',
              runtime: 'sh',
              depends_on: producers.map(node => node.id),
              script: values
                .map(
                  (_, index) =>
                    `printf '%s' $p${index}.output > ${JSON.stringify(join(testDir, `value-${index}`))}`
                )
                .join('\n'),
            },
          ],
        },
      })
    );
    for (const [index, value] of values.entries()) {
      expect(await readFile(join(testDir, `value-${index}`), 'utf8')).toBe(value);
    }
    const spills = join(artifactsDir, '.archon', 'node-output-spills');
    const files = await readdir(spills).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    expect(files.filter(file => file.endsWith('.nodeoutput'))).toEqual([]);
    expect(
      persistedEvents(deps.store).some(
        event => event.event_type === 'node_completed' && event.step_name === 'consume'
      )
    ).toBe(true);
  });

  it('delivers a large authored body without putting it in argv', async () => {
    const deps = createMockDeps();
    const result = await executeDagWorkflow(
      dagOptions({
        deps,
        cwd: testDir,
        workflowRun: makeWorkflowRun('large-body'),
        workflow: {
          name: 'large-body',
          nodes: [
            {
              id: 'body',
              kind: 'exec',
              runtime: 'sh',
              script: `# ${'x'.repeat(3_000_000)}\nprintf complete`,
            },
          ],
        },
      })
    );
    expect(result).toBe('complete');
  }, 20_000);

  it('gives a path variable exactly, quoted or not', async () => {
    const result = await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(),
        cwd: testDir,
        docsDir: 'C:\\a  b\\docs',
        workflowRun: makeWorkflowRun('path-variable'),
        workflow: {
          name: 'path-variable',
          nodes: [
            {
              id: 'paths',
              kind: 'exec',
              runtime: 'sh',
              script: `printf '[%s]' $DOCS_DIR/out.md "$DOCS_DIR/out.md"`,
            },
          ],
        },
      })
    );
    expect(result).toBe('[C:\\a  b\\docs/out.md][C:\\a  b\\docs/out.md]');
  });

  it('reads an input at the env limit literally, and refuses a literal read one byte over', async () => {
    const deps = createMockDeps();
    const edge = valueAtEnvLimit('INPUTS_EDGE');
    await executeDagWorkflow(
      dagOptions({
        deps,
        cwd: testDir,
        workflowRun: makeWorkflowRun('env-limit', {
          metadata: { inputs: { edge, big: valueAtEnvLimit('INPUTS_BIG', 1) } },
        }),
        workflow: {
          name: 'env-limit',
          nodes: [
            { id: 'edge', kind: 'exec', runtime: 'sh', script: 'echo ${#INPUTS_EDGE}' },
            { id: 'big', kind: 'exec', runtime: 'sh', script: 'echo ${#INPUTS_BIG}' },
          ],
        },
      })
    );
    const events = persistedEvents(deps.store);
    const completed = events.find(
      event => event.event_type === 'node_completed' && event.step_name === 'edge'
    );
    expect(completed?.data?.node_output).toBe(String(edge.length));
    const failed = events.find(
      event => event.event_type === 'node_failed' && event.step_name === 'big'
    );
    expect(String(failed?.data?.error)).toContain(
      "Node 'big' (bash line 1) reads input 'big' (INPUTS_BIG) from the environment"
    );
  });

  it('bash node stdout is available for downstream $nodeId.output substitution', async () => {
    const mockDeps = createMockDeps();
    const platform = createMockPlatform();
    const workflowRun = makeWorkflowRun('bash-test-run-id', {
      workflow_name: 'bash-test',
      conversation_id: 'conv-bash',
      user_message: 'bash test message',
    });

    // Write a command file for the downstream AI node
    const commandsDir = join(testDir, '.archon', 'commands');
    await mkdir(commandsDir, { recursive: true });
    await writeFile(join(commandsDir, 'my-cmd.md'), 'Process: $stats.output');

    const nodes: DagNode[] = [
      { id: 'stats', kind: 'exec', runtime: 'sh', script: 'echo "42 files"' },
      {
        id: 'process',
        kind: 'agent',
        source: { kind: 'command', name: 'my-cmd' },
        depends_on: ['stats'],
      },
    ];

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        platform,
        conversationId: 'conv-bash',
        cwd: testDir,
        workflow: { name: 'bash-subst-test', nodes },
        workflowRun,
      })
    );

    // AI client should have been called for the downstream node
    expect(mockSendQueryDag.mock.calls.length).toBe(1);
    // The prompt should contain the substituted bash output
    const prompt = mockSendQueryDag.mock.calls[0][0] as string;
    expect(prompt).toContain('42 files');
  });

  it('failure message surfaces stderr and does not leak the "Command failed: bash -c <body>" prefix', async () => {
    const mockDeps = createMockDeps();
    const platform = createMockPlatform();
    const workflowRun = makeWorkflowRun('bash-1389-run-id', {
      workflow_name: 'bash-1389',
      conversation_id: 'conv-1389b',
      user_message: 'test',
    });

    // The marker appears only in the script body (never echoed to stdout or
    // stderr). If it shows up in errorMsg the "Command failed: bash -c <body>"
    // prefix line was not stripped. The stdout echo is separately asserted so a
    // regression that drops stdout from the diagnostics is caught.
    const bashNode: ExecNode = {
      id: 'fail-bash-1389',
      kind: 'exec',
      runtime: 'sh',
      script:
        'UNIQUE_CMDLINE_MARKER_1389=; echo "stdout context before failure"; echo "diagnostic from stderr" >&2; exit 1',
    };

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        platform,
        conversationId: 'conv-1389b',
        cwd: testDir,
        workflow: { name: 'bash-1389', nodes: [bashNode] },
        workflowRun,
      })
    );

    const eventCalls = (mockDeps.store.createWorkflowEvent as ReturnType<typeof mock>).mock.calls;
    const failedEvent = eventCalls.find(
      (call: unknown[]) =>
        (call[0] as { event_type: string }).event_type === 'node_failed' &&
        (call[0] as { step_name: string }).step_name === 'fail-bash-1389'
    );
    expect(failedEvent).toBeDefined();
    const errorMsg = (failedEvent![0] as { data: { error: string } }).data.error;
    expect(errorMsg).toContain("Bash node 'fail-bash-1389' failed");
    expect(errorMsg).toContain('[exit 1]');
    expect(errorMsg).not.toContain('Command failed:');
    expect(errorMsg).not.toContain('UNIQUE_CMDLINE_MARKER_1389');
    expect(errorMsg).toContain('diagnostic from stderr');
    expect(errorMsg).toContain('stdout context before failure');
    expect(errorMsg).toContain('[stderr]');
    expect(errorMsg).toContain('[stdout]');
  });

  // A small limit, so the overflow does not take a 64 MiB write.
  const outputLimitBytes = 64 * 1024;
  it.each([
    {
      label: "Bash node 'big-bash'",
      node: {
        id: 'big-bash',
        kind: 'exec',
        runtime: 'sh',
        script: `head -c ${outputLimitBytes + 1} /dev/zero | tr '\\0' q`,
      },
    },
    {
      label: "Script node 'big-script'",
      node: {
        id: 'big-script',
        kind: 'exec',
        runtime: 'bun',
        script: `process.stdout.write(Buffer.alloc(${outputLimitBytes + 1}, 'q'));`,
      },
    },
  ] satisfies { label: string; node: ExecNode }[])(
    '$label past the output limit fails naming the node and the limit',
    async ({ label, node }) => {
      const mockDeps = createMockDeps();
      const original = subprocess.runSubprocess;
      const spy = spyOn(subprocess, 'runSubprocess').mockImplementation(
        (context, cmd, args, options) =>
          original(context, cmd, args, { ...options, outputLimitBytes })
      );
      try {
        await executeDagWorkflow(
          dagOptions({
            deps: mockDeps,
            cwd: testDir,
            workflow: { name: 'output-limit', nodes: [node] },
            workflowRun: makeWorkflowRun('output-limit-run'),
          })
        );
      } finally {
        spy.mockRestore();
      }
      const error = persistedEvents(mockDeps.store).find(
        event => event.event_type === 'node_failed' && event.step_name === node.id
      )?.data?.error;
      expect(error).toStartWith(`${label} failed [error ERR_CHILD_PROCESS_STDIO_MAXBUFFER]`);
      expect(error).toContain(String(outputLimitBytes));
      expect(error).not.toContain('qqqq');
    }
  );

  it("relays only the bounded tail of a successful node's stderr", async () => {
    const platform = createMockPlatform();
    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(),
        platform,
        cwd: testDir,
        workflow: {
          name: 'verbose-stderr',
          nodes: [
            {
              id: 'verbose',
              kind: 'exec',
              runtime: 'sh',
              script: "head -c 5000000 /dev/zero | tr '\\0' y >&2; printf done",
            },
          ],
        },
        workflowRun: makeWorkflowRun('verbose-stderr-run'),
      })
    );
    const relayed = (platform.sendMessage as ReturnType<typeof mock>).mock.calls
      .map(call => String(call[1]))
      .filter(message => message.startsWith("Bash node 'verbose' stderr:"));
    expect(relayed).toHaveLength(1);
    expect(relayed[0]).toContain('y'.repeat(1000));
    expect(relayed[0]?.length).toBeLessThan(2100);
  });

  describe('failed node structured fields', () => {
    async function failedData(script: string, extra: Partial<ExecNode> = {}) {
      const mockDeps = createMockDeps();
      const bashNode: ExecNode = { id: 'check', kind: 'exec', runtime: 'sh', script, ...extra };
      await executeDagWorkflow(
        dagOptions({
          deps: mockDeps,
          platform: createMockPlatform(),
          conversationId: 'conv-failed-fields',
          cwd: testDir,
          workflow: { name: 'bash-failed-fields', nodes: [bashNode] },
          workflowRun: makeWorkflowRun('bash-failed-fields-run', {
            workflow_name: 'bash-failed-fields',
            conversation_id: 'conv-failed-fields',
            user_message: 'test',
          }),
        })
      );
      const failed = persistedEvents(mockDeps.store).find(
        event => event.event_type === 'node_failed' && event.step_name === 'check'
      );
      expect(failed).toBeDefined();
      return failed!.data as Record<string, unknown>;
    }

    it('records the exit code and the stdout exactly as written', async () => {
      const data = await failedData('printf "  line1\\nline2\\n\\n"; exit 3');
      expect(data.exit_code).toBe(3);
      expect(data.failure_kind).toBe('exec_failed');
      expect(data.node_output).toBe('  line1\nline2\n\n');
      expect(data).not.toHaveProperty('node_output_truncated');
    });

    it('records no output when the process wrote no stdout', async () => {
      const data = await failedData('echo only-stderr >&2; exit 1');
      expect(data.exit_code).toBe(1);
      expect(data).not.toHaveProperty('node_output');
    });

    it('marks a stdout tail that dropped its head as truncated', async () => {
      const data = await failedData('head -c 5000 /dev/zero | tr "\\0" x; exit 1');
      expect(data.node_output_truncated).toBe(true);
      expect(data.node_output).toBe('x'.repeat(2000));
      expect(data.node_output_original_bytes).toBe(5000);
    });

    it('omits the exit code of a timed-out process that traps SIGTERM and exits with one', async () => {
      // A real run installs a recorder, which routes the node through the owned process
      // group, whose rejection keeps the numeric exit status of a timed-out child.
      const trees = recordNodeProcessTrees();
      try {
        const data = await failedData("trap 'exit 3' TERM; while :; do :; done", {
          timeout: 500,
        });
        expect(data.failure_kind).toBe('timeout');
        expect(data).not.toHaveProperty('exit_code');
      } finally {
        trees.release();
      }
    });
  });

  const containerBashNodes: [string, TestWorkflowDefinition['nodes'][number]][] = [
    ['bash node', { id: 'shell', kind: 'exec', runtime: 'sh', script: 'echo not reached' }],
    [
      'loop until_bash',
      {
        id: 'shell',
        kind: 'loop',
        loop: {
          prompt: 'Work.',
          until_bash: 'exit 0',
          max_iterations: 1,
          fresh_context: false,
        },
      },
    ],
    [
      'loop_group until_bash',
      {
        id: 'shell',
        kind: 'loop_group',
        loop_group: {
          until_bash: 'exit 0',
          max_iterations: 1,
          fresh_context: false,
          nodes: [{ id: 'work', kind: 'agent', source: { kind: 'inline', prompt: 'Work.' } }],
        },
      },
    ],
  ];
  it.each(containerBashNodes)(
    'rejects NUL in a %s before executing a prefix',
    async (_label, node) => {
      const marker = join(testDir, 'nul-prefix');
      const source = `printf before > ${JSON.stringify(marker)} # '\0'\nexit 7`;
      if (node.kind === 'exec') node = { ...node, script: source };
      else if (node.kind === 'loop') {
        node = { ...node, loop: { ...node.loop, until_bash: source } };
      } else if (node.kind === 'loop_group') {
        node = { ...node, loop_group: { ...node.loop_group, until_bash: source } };
      } else throw new Error('Expected a Bash invocation fixture');
      const deps = createMockDeps();
      await executeDagWorkflow(
        dagOptions({
          deps,
          cwd: testDir,
          workflow: { name: 'nul-source', nodes: [node] },
          workflowRun: makeWorkflowRun('nul-source'),
        })
      );
      expect(await Bun.file(marker).exists()).toBe(false);
      const events = persistedEvents(deps.store).filter(event => event.step_name === 'shell');
      expect(events.some(event => event.event_type === 'node_completed')).toBe(false);
      expect(events.find(event => event.event_type === 'node_failed')?.data?.error).toContain(
        'NUL'
      );
    }
  );

  it.each(
    containerBashNodes.flatMap(([label, node]) =>
      (['ENOENT', 'EACCES'] as const).map(code => [label, code, node] as const)
    )
  )('a container %s keeps Docker %s spawn attribution', async (_label, code, node) => {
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
          workflow: { name: 'container-bash-spawn', nodes: [node] },
          workflowRun: makeWorkflowRun('container-bash-spawn-run'),
          execContext: { kind: 'container', containerId: 'bash-container' },
        })
      );
    } finally {
      execSpy.mockRestore();
    }

    const failed = persistedEvents(mockDeps.store).find(
      event => event.event_type === 'node_failed' && event.step_name === 'shell'
    );
    expect(failed?.data?.error).toContain(`spawn docker ${code}`);
    expect(failed?.data?.error).not.toContain('ARCHON_BASH_PATH');
    expect(failed?.data?.error).not.toContain('permission denied (check cwd permissions)');
  });

  it.each(['ENOENT', 'ENOTDIR'] as const)(
    'reports the attempted Bash path and configuration hint for host %s',
    async code => {
      const deps = createMockDeps();
      const bashPath = git.resolveBashPath();
      const execSpy = spyOnNodeExec().mockRejectedValue(
        Object.assign(new Error(`spawn ${bashPath} ${code}`), { code })
      );
      try {
        await executeDagWorkflow(
          dagOptions({
            deps,
            cwd: testDir,
            workflow: {
              name: 'host-bash-spawn',
              nodes: [{ id: 'shell', kind: 'exec', runtime: 'sh', script: 'echo unreachable' }],
            },
            workflowRun: makeWorkflowRun('host-bash-spawn-run'),
          })
        );
        expect(execSpy).toHaveBeenCalledWith(bashPath, expect.any(Array), expect.any(Object));
        const failed = persistedEvents(deps.store).find(
          event => event.event_type === 'node_failed' && event.step_name === 'shell'
        );
        expect(failed?.data?.error).toContain(`bash executable not found at '${bashPath}'`);
        expect(failed?.data?.error).toContain('Set ARCHON_BASH_PATH');
      } finally {
        execSpy.mockRestore();
      }
    }
  );

  it('names the Bash it ran when a host bash node exits without output', async () => {
    const deps = createMockDeps();
    const bashPath = git.resolveBashPath();
    const execSpy = spyOnNodeExec().mockRejectedValue(
      Object.assign(new Error('Command failed'), {
        code: 66,
        stdout: '',
        stderr: '',
        commandFailed: true,
      })
    );
    try {
      await executeDagWorkflow(
        dagOptions({
          deps,
          cwd: testDir,
          workflow: {
            name: 'host-bash-silent-exit',
            nodes: [{ id: 'shell', kind: 'exec', runtime: 'sh', script: 'set -e; echo hi' }],
          },
          workflowRun: makeWorkflowRun('host-bash-silent-exit-run'),
        })
      );
      const failed = persistedEvents(deps.store).find(
        event => event.event_type === 'node_failed' && event.step_name === 'shell'
      );
      expect(failed?.data?.error).toContain('[exit 66]');
      expect(failed?.data?.error).toContain(`'${bashPath}'`);
    } finally {
      execSpy.mockRestore();
    }
  });

  it('bash node output with shell metacharacters does not inject into downstream bash script', async () => {
    const mockDeps = createMockDeps();
    const platform = createMockPlatform();
    const workflowRun = makeWorkflowRun('bash-injection-run-id', {
      workflow_name: 'bash-injection-test',
      conversation_id: 'conv-injection',
      user_message: 'test',
    });

    // upstream: outputs a value containing shell metacharacters
    // downstream: embeds $upstream.output literally in a bash script
    // If injection were present, the semicolon would split into two commands and INJECTED would print
    const nodes: DagNode[] = [
      { id: 'upstream', kind: 'exec', runtime: 'sh', script: 'printf "%s" "safe; echo INJECTED"' },
      {
        id: 'downstream',
        kind: 'exec',
        runtime: 'sh',
        script: 'result=$upstream.output; echo "got: $result"',
        depends_on: ['upstream'],
      },
    ];

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        platform,
        conversationId: 'conv-injection',
        cwd: testDir,
        workflow: { name: 'bash-injection-test', nodes },
        workflowRun,
      })
    );

    // No AI calls
    expect(mockSendQueryDag.mock.calls.length).toBe(0);

    // The downstream node received the upstream output as one literal value.
    // Under injection the `;` would split it, `echo INJECTED` would run as its
    // own command, and the recorded output would read `got: safe` — so pinning
    // the exact output is what proves the absence, not a message scan (#3167).
    const downstream = persistedEvents(mockDeps.store).find(
      event => event.event_type === 'node_completed' && event.step_name === 'downstream'
    );
    expect(downstream?.data?.node_output).toBe('got: safe; echo INJECTED');
  });

  it('passes user message through env vars, not string substitution, preventing shell injection', async () => {
    const execSpy = spyOnNodeExec().mockResolvedValue({ stdout: 'ok\n', stderr: '' });
    try {
      const mockDeps = createMockDeps();
      const platform = createMockPlatform();
      const workflowRun = makeWorkflowRun('bash-shell-safe-run-id', {
        workflow_name: 'bash-shell-safe',
        conversation_id: 'conv-shell-safe',
        user_message: '$(rm -rf /)',
      });

      const bashNode: ExecNode = {
        id: 'safe',
        kind: 'exec',
        runtime: 'sh',
        script: 'echo $USER_MESSAGE',
      };

      await executeDagWorkflow(
        dagOptions({
          deps: mockDeps,
          platform,
          conversationId: 'conv-shell-safe',
          cwd: testDir,
          workflow: { name: 'bash-shell-safe-test', nodes: [bashNode] },
          workflowRun,
        })
      );

      const nodeCalls = nodeExecCalls(execSpy.mock.calls);
      expect(nodeCalls).toHaveLength(1);
      const firstCall = nodeCalls[0];

      expect(firstCall?.[1]).toEqual(bashInvocation('echo $USER_MESSAGE').args);
      expect(firstCall?.[2]?.input).toBe('echo $USER_MESSAGE');

      // The env must contain the user message
      const envArg = (firstCall?.[2] as { env: NodeJS.ProcessEnv }).env;
      expect(envArg?.USER_MESSAGE).toBe('$(rm -rf /)');
      expect(envArg?.ARGUMENTS).toBe('$(rm -rf /)');
    } finally {
      execSpy.mockRestore();
    }
  });
});

describe('executeDagWorkflow -- env var injection', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = join(tmpdir(), `dag-env-test-${Date.now()}`);
    await mkdir(testDir, { recursive: true });
    await writeFile(join(testDir, '.archon', 'commands', 'my-cmd.md'), '# Test', {
      flag: 'w',
    }).catch(async () => {
      await mkdir(join(testDir, '.archon', 'commands'), { recursive: true });
      await writeFile(join(testDir, '.archon', 'commands', 'my-cmd.md'), '# Test');
    });
    mockSendQueryDag.mockClear();
    mockGetAgentProviderDag.mockImplementation(() => ({
      sendQuery: mockSendQueryDag,
      checkCredential: async () => ({ state: 'not_checked' as const, source: 'native' as const }),
      listModels: async () => ({ state: 'unsupported' as const }),
      getType: () => 'claude',
      getCapabilities: mockClaudeCapabilities,
    }));
  });

  afterEach(async () => {
    mockGetAgentProviderDag.mockImplementation(() => ({
      sendQuery: mockSendQueryDag,
      checkCredential: async () => ({ state: 'not_checked' as const, source: 'native' as const }),
      listModels: async () => ({ state: 'unsupported' as const }),
      getType: () => 'claude',
      getCapabilities: mockClaudeCapabilities,
    }));
    await removeTempTree(testDir);
  });

  it("passes config.envVars and the Claude delivery as env to a Claude node's request", async () => {
    const mockDeps = createMockDeps();
    const platform = createMockPlatform();
    const workflowRun = makeWorkflowRun();

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        platform,
        cwd: testDir,
        workflow: {
          name: 'dag-env-test',
          nodes: [{ id: 'task', kind: 'agent', source: { kind: 'command', name: 'my-cmd' } }],
        },
        workflowRun,
        config: {
          ...minimalConfig,
          envVars: {
            MY_SECRET: 'abc123',
            ANTHROPIC_API_KEY: 'project-key',
            GIT_AUTHOR_NAME: 'connected-author',
            GIT_AUTHOR_EMAIL: '42+connected-author@users.noreply.github.com',
          },
          protectedEnvKeys: ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL'],
          providerCredentials: {
            claude: { env: { ANTHROPIC_API_KEY: 'acting-user-secret' }, userCredentials: [] },
          },
        },
      })
    );

    expect(mockSendQueryDag.mock.calls.length).toBeGreaterThan(0);
    const optionsArg = mockSendQueryDag.mock.calls[0][3] as Record<string, unknown>;
    expect(optionsArg?.env).toMatchObject({
      MY_SECRET: 'abc123',
      ANTHROPIC_API_KEY: 'acting-user-secret',
      GIT_AUTHOR_NAME: 'connected-author',
      GIT_AUTHOR_EMAIL: '42+connected-author@users.noreply.github.com',
    });
    expect(optionsArg?.userCredentialEnvKeys).toEqual(['ANTHROPIC_API_KEY']);
    expect(optionsArg?.protectedEnvKeys).toEqual([
      'GIT_AUTHOR_NAME',
      'GIT_AUTHOR_EMAIL',
      'ANTHROPIC_API_KEY',
    ]);
  });

  it('gives each provider only its own delivery of one subscription, and a shell none of it', async () => {
    const mockDeps = createMockDeps();
    // One ChatGPT subscription, delivered to Pi as data and to Codex as env.
    const grant = {
      vendor: 'openai',
      kind: 'oauth',
      grant: { access: 'pi-grant-access', refresh: 'pi-grant-refresh' },
    } as const;
    const codexEnv = { ARCHON_CODEX_CHATGPT_ACCESS_TOKEN: 'pi-grant-access' };

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        platform: createMockPlatform(),
        cwd: testDir,
        workflow: {
          name: 'dag-provider-env-test',
          nodes: [
            {
              id: 'task',
              kind: 'agent',
              provider: 'pi',
              model: 'openai-codex/gpt-5.5',
              source: { kind: 'command', name: 'my-cmd' },
            },
            {
              id: 'claude-task',
              kind: 'agent',
              provider: 'claude',
              depends_on: ['task'],
              source: { kind: 'command', name: 'my-cmd' },
            },
            {
              id: 'codex-task',
              kind: 'agent',
              provider: 'codex',
              depends_on: ['claude-task'],
              source: { kind: 'command', name: 'my-cmd' },
            },
            {
              id: 'shell',
              kind: 'exec',
              runtime: 'sh',
              script: 'printf "%s|%s" "$(env | grep -c pi-grant)" "$MY_SECRET"',
            },
          ],
        },
        workflowRun: makeWorkflowRun(),
        config: {
          ...minimalConfig,
          envVars: { MY_SECRET: 'abc123' },
          providerCredentials: {
            pi: { env: {}, userCredentials: [grant], current: async () => grant },
            codex: { env: codexEnv, userCredentials: [] },
          },
        },
      })
    );

    // `depends_on` orders the three requests: Pi, then Claude, then Codex.
    for (const provider of ['pi', 'claude', 'codex']) {
      expect(mockGetAgentProviderDag).toHaveBeenCalledWith(provider);
    }
    expect(mockSendQueryDag.mock.calls).toHaveLength(3);
    const [pi, claude, codex] = mockSendQueryDag.mock.calls.map(
      call => call[3] as SendQueryOptions
    );
    expect(pi?.userCredentials).toEqual([grant]);
    expect(codex?.env).toMatchObject({ MY_SECRET: 'abc123', ...codexEnv });
    expect(codex?.userCredentialEnvKeys).toEqual(Object.keys(codexEnv));
    for (const options of [pi, claude]) {
      expect(options?.env).toMatchObject({ MY_SECRET: 'abc123' });
      expect(JSON.stringify(options?.env)).not.toContain('pi-grant');
    }
    expect(claude?.userCredentials).toBeUndefined();
    expect(codex?.userCredentials).toBeUndefined();
    const shell = persistedEvents(mockDeps.store).find(
      event => event.event_type === 'node_completed' && event.step_name === 'shell'
    );
    expect(shell?.data?.node_output).toBe('0|abc123');
  });

  // The test preload gives this process a scratch ARCHON_HOME, a non-default home.
  it("moves the install's ARCHON_HOME to ARCHON_INSTALL_HOME for every agent provider, not for a shell", async () => {
    const mockDeps = createMockDeps();
    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        platform: createMockPlatform(),
        cwd: testDir,
        workflow: {
          name: 'dag-home-test',
          nodes: [
            {
              id: 'pi',
              kind: 'agent',
              provider: 'pi',
              source: { kind: 'command', name: 'my-cmd' },
            },
            {
              id: 'claude',
              kind: 'agent',
              provider: 'claude',
              depends_on: ['pi'],
              source: { kind: 'command', name: 'my-cmd' },
            },
            {
              id: 'codex',
              kind: 'agent',
              provider: 'codex',
              depends_on: ['claude'],
              source: { kind: 'command', name: 'my-cmd' },
            },
            { id: 'shell', kind: 'exec', runtime: 'sh', script: 'printf %s "$ARCHON_HOME"' },
          ],
        },
        workflowRun: makeWorkflowRun(),
      })
    );

    for (const provider of ['pi', 'claude', 'codex']) {
      expect(mockGetAgentProviderDag).toHaveBeenCalledWith(provider);
    }
    expect(mockSendQueryDag.mock.calls).toHaveLength(3);
    for (const call of mockSendQueryDag.mock.calls) {
      expect((call[3] as SendQueryOptions).env).toMatchObject({
        ARCHON_HOME: '',
        ARCHON_INSTALL_HOME: process.env.ARCHON_HOME,
      });
    }
    const shell = persistedEvents(mockDeps.store).find(
      event => event.event_type === 'node_completed' && event.step_name === 'shell'
    );
    expect(shell?.data?.node_output).toBe(process.env.ARCHON_HOME);
  });

  // A foreground run started from an agent's shell: the engine has ARCHON_HOME blank and
  // the install's home in ARCHON_INSTALL_HOME. Its bash node still gets the home.
  it("gives a bash node the install's ARCHON_HOME when the engine runs on the carrier", async () => {
    const home = process.env.ARCHON_HOME ?? '';
    const mockDeps = createMockDeps();
    process.env.ARCHON_HOME = '';
    process.env.ARCHON_INSTALL_HOME = home;
    try {
      await executeDagWorkflow(
        dagOptions({
          deps: mockDeps,
          platform: createMockPlatform(),
          cwd: testDir,
          workflow: {
            name: 'dag-nested-home-test',
            nodes: [
              { id: 'shell', kind: 'exec', runtime: 'sh', script: 'printf %s "$ARCHON_HOME"' },
            ],
          },
          workflowRun: makeWorkflowRun(),
        })
      );
    } finally {
      process.env.ARCHON_HOME = home;
      process.env.ARCHON_INSTALL_HOME = '';
    }
    const shell = persistedEvents(mockDeps.store).find(
      event => event.event_type === 'node_completed' && event.step_name === 'shell'
    );
    expect(shell?.data?.node_output).toBe(home);
  });

  describe('run identity', () => {
    const cliCommand = JSON.stringify(['/opt/archon/bin/archon']);
    let savedCliCommand: string | undefined;
    beforeEach(() => {
      savedCliCommand = process.env.ARCHON_CLI_COMMAND;
      process.env.ARCHON_CLI_COMMAND = cliCommand;
    });
    afterEach(() => {
      if (savedCliCommand === undefined) delete process.env.ARCHON_CLI_COMMAND;
      else process.env.ARCHON_CLI_COMMAND = savedCliCommand;
    });

    const shimDir = (): string => installArchonCliShim(['/opt/archon/bin/archon']);

    const shadowingEnv = {
      MY_VAR: 'keep-me',
      WORKFLOW_ID: 'project-run',
      ARCHON_NODE_EXECUTION: '{"runId":"project-run","path":"elsewhere"}',
      ARCHON_CLI_COMMAND: '["project-archon"]',
      ARCHON_HOME: resolve('/project-home'),
      ARCHON_DOCKER: 'true',
      ARTIFACTS_DIR: '/project/artifacts',
    };
    // Not the checkout and not the fixture default, so a wrong source cannot pass.
    const runArtifactsDir = (): string => join(testDir, 'run-artifacts');

    async function runIdentityEnv(
      node: TestWorkflowDefinition['nodes'][number],
      envVars: Record<string, string>
    ): Promise<{
      env: Record<string, string>;
      execution: Record<string, unknown>;
      prompt: string;
    }> {
      const store = createMockStore();
      await executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(store),
          platform: createMockPlatform(),
          cwd: testDir,
          workflow: { name: 'dag-identity', nodes: [node] },
          workflowRun: makeWorkflowRun('identity-run'),
          artifactsDir: runArtifactsDir(),
          config: { ...minimalConfig, envVars },
        })
      );
      const [prompt, , , options] = mockSendQueryDag.mock.calls[0] ?? [];
      const env = (options as { env: Record<string, string> }).env;
      return {
        env,
        execution: JSON.parse(env.ARCHON_NODE_EXECUTION ?? ''),
        prompt: String(prompt),
      };
    }

    it("a prompt: node's environment carries its run, node, artifacts and the CLI command", async () => {
      const { env, execution, prompt } = await runIdentityEnv(
        {
          id: 'notes',
          kind: 'agent',
          source: { kind: 'inline', prompt: 'Keep notes in $ARTIFACTS_DIR.' },
        },
        {}
      );
      // The search path also arrives (under the inherited key's spelling); the CLI
      // integration test proves where it leads.
      expect(
        Object.keys(env)
          .filter(key => key.toUpperCase() !== 'PATH')
          .sort()
      ).toEqual([
        'ARCHON_AGENT_SHELL',
        'ARCHON_CLI_COMMAND',
        'ARCHON_DOCKER',
        'ARCHON_HOME',
        'ARCHON_INSTALL_HOME',
        'ARCHON_NODE_EXECUTION',
        'ARTIFACTS_DIR',
        'WORKFLOW_ID',
      ]);
      expect(env.WORKFLOW_ID).toBe('identity-run');
      // `archon forge` in the agent's shell bounds its rate-limit wait by this mark.
      expect(env.ARCHON_AGENT_SHELL).toBe('1');
      // The provider gets the directory the prompt names.
      expect(env.ARTIFACTS_DIR).toBe(runArtifactsDir());
      expect(prompt).toContain(`Keep notes in ${runArtifactsDir()}.`);
      expect(env.ARCHON_CLI_COMMAND).toBe(cliCommand);
      expect(execution).toMatchObject({ runId: 'identity-run', path: 'notes' });
      expect(execution).toHaveProperty('invocation');
      expect(execution).toHaveProperty('attempt');
    });

    it('project env cannot shadow the identity of a prompt: node', async () => {
      const { env, execution } = await runIdentityEnv(
        { id: 'notes', kind: 'agent', source: { kind: 'inline', prompt: 'Keep notes.' } },
        shadowingEnv
      );
      expect(env.MY_VAR).toBe('keep-me');
      expect(env.WORKFLOW_ID).toBe('identity-run');
      expect(env.ARTIFACTS_DIR).toBe(runArtifactsDir());
      expect(env.ARCHON_CLI_COMMAND).toBe(cliCommand);
      expect(env.ARCHON_HOME).toBe('');
      // Project env cannot move the install either: the carrier is the engine's own home.
      expect(env.ARCHON_INSTALL_HOME).toBe(process.env.ARCHON_HOME ?? '');
      expect(env.ARCHON_DOCKER).toBe('false');
      expect(execution).toMatchObject({ runId: 'identity-run', path: 'notes' });
    });

    it("a loop node's iterations carry the loop's run and node", async () => {
      mockSendQueryDag.mockImplementationOnce(async function* () {
        yield { type: 'result', sessionId: 's', text: 'Done.' };
      });
      const { env, execution } = await runIdentityEnv(
        {
          id: 'iterate',
          kind: 'loop',
          loop: { prompt: 'Work.', until_bash: 'true', max_iterations: 2, fresh_context: false },
        },
        shadowingEnv
      );
      expect(env.MY_VAR).toBe('keep-me');
      expect(env.WORKFLOW_ID).toBe('identity-run');
      expect(env.ARTIFACTS_DIR).toBe(runArtifactsDir());
      expect(env.ARCHON_CLI_COMMAND).toBe(cliCommand);
      expect(env.ARCHON_HOME).toBe('');
      expect(envPath(env)?.split(delimiter)[0]).toBe(shimDir());
      expect(execution).toMatchObject({ runId: 'identity-run', path: 'iterate' });
    });

    async function shellNodeEnv(envVars: Record<string, string>): Promise<NodeJS.ProcessEnv> {
      const execSpy = spyOnNodeExec().mockResolvedValue({ stdout: 'ok\n', stderr: '' });
      try {
        await executeDagWorkflow(
          dagOptions({
            deps: createMockDeps(createMockStore()),
            platform: createMockPlatform(),
            cwd: testDir,
            workflow: {
              name: 'dag-identity',
              nodes: [{ id: 'shell', kind: 'exec', runtime: 'sh', script: 'archon version' }],
            },
            workflowRun: makeWorkflowRun('identity-run'),
            config: { ...minimalConfig, envVars },
          })
        );
        const [call] = nodeExecCalls(execSpy.mock.calls);
        return (call?.[2] as { env: NodeJS.ProcessEnv }).env;
      } finally {
        execSpy.mockRestore();
      }
    }

    it("project env cannot shadow a host shell node's CLI command, archon shim or home", async () => {
      const env = await shellNodeEnv({ ...shadowingEnv, PATH: '/project/bin' });
      expect(env.ARCHON_CLI_COMMAND).toBe(cliCommand);
      expect(env.ARCHON_HOME).toBe(process.env.ARCHON_HOME);
      expect(env.PATH).toBe(shimDir() + delimiter + '/project/bin');
    });

    it.skipIf(process.platform === 'win32')(
      "a bare published command reaches the host's install, not one the project PATH puts first",
      async () => {
        const hostBin = join(testDir, 'host-bin');
        const projectBin = join(testDir, 'project-bin');
        for (const [dir, name] of [
          [hostBin, 'host'],
          [projectBin, 'project'],
        ] as const) {
          await mkdir(dir);
          await writeFile(join(dir, 'archon'), `#!/bin/sh\necho ${name}\n`, { mode: 0o755 });
        }
        const host: NodeJS.ProcessEnv = { PATH: hostBin + delimiter + (process.env.PATH ?? '') };
        publishArchonCliCommand(host, ['archon']);
        process.env.ARCHON_CLI_COMMAND = host.ARCHON_CLI_COMMAND;
        const env = await shellNodeEnv({
          PATH: projectBin + delimiter + (process.env.PATH ?? ''),
        });
        const run = (argv: string[]): string =>
          Bun.spawnSync(argv, { env, stdout: 'pipe' }).stdout.toString();
        // What a script node spawns, and what `archon` in a bash or agent shell runs.
        expect(run(JSON.parse(env.ARCHON_CLI_COMMAND ?? 'null'))).toBe('host\n');
        expect(run(['/bin/sh', '-c', 'archon'])).toBe('host\n');
      }
    );

    it('a shell node inheriting a Windows-style Path gets the shim first under that key', async () => {
      const inherited = process.env.PATH;
      delete process.env.PATH;
      process.env.Path = '/inherited/bin';
      try {
        const env = await shellNodeEnv({});
        expect(env.Path).toBe(shimDir() + delimiter + '/inherited/bin');
        expect(env).not.toHaveProperty('PATH');
      } finally {
        delete process.env.Path;
        process.env.PATH = inherited;
      }
    });

    it('a container run owns ARCHON_CLI_COMMAND as empty, so project env cannot supply one', async () => {
      const execSpy = stubMissingContainer();
      try {
        await executeDagWorkflow(
          dagOptions({
            deps: createMockDeps(createMockStore()),
            cwd: testDir,
            workflow: {
              name: 'dag-identity',
              nodes: [
                { id: 'notes', kind: 'agent', source: { kind: 'inline', prompt: 'Keep notes.' } },
              ],
            },
            workflowRun: makeWorkflowRun('identity-run'),
            config: { ...minimalConfig, envVars: shadowingEnv },
            execContext: { kind: 'container', containerId: 'identity-container' },
          })
        );
      } finally {
        execSpy.mockRestore();
      }
      const env = (mockSendQueryDag.mock.calls[0]?.[3] as { env: Record<string, string> }).env;
      expect(env.ARCHON_CLI_COMMAND).toBe('');
      expect(env.WORKFLOW_ID).toBe('identity-run');
      expect(JSON.parse(env.ARCHON_NODE_EXECUTION ?? '')).toMatchObject({
        runId: 'identity-run',
        path: 'notes',
      });
    });
  });
});
