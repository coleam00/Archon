// @archon-test-isolated
import { describe, expect, test, spyOn } from 'bun:test';
import * as git from '@archon/git';
import { applyRunEnvironment } from './run-preflight';
import { existsSync, readdirSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { buildExecNodeEnvironment } from './exec-environment';
import { join, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeTestWorkflow } from './test-utils';
import { dryRunResultSchema, formatDryRunTrace } from './dry-run';
import { dryRunWorkflow, useDryRunFiles } from './dry-run-test-utils';
import { inputEnvKey } from './schemas/node-bindings';
import * as subprocess from './subprocess';
import * as execution from './dry-run/execution';
import { processHasExited } from '@archon/paths/test-utils';
import { nodeArtifactsListingSchema } from './schemas/node-artifact';
import { nodeOutcomesListingSchema } from './schemas/node-outcomes';

const { temporaryDirectory } = useDryRunFiles();

/** What ARCHON_RUN_ENV_KEYS lists for a node without inputs. */
const runEnvKeys = Object.keys(
  buildExecNodeEnvironment({
    artifactsDir: '',
    stateDir: '',
    logDir: '',
    workflowId: '',
    baseBranch: '',
    docsDir: '',
    userMessage: '',
    loopPrevOutput: '',
    typedArtifactsFile: '',
    nodeOutcomesFile: '',
    nodeExecution: null,
    inputEnvKeys: [],
  })
);

describe('dry-run code execution', () => {
  test('releases each node scratch before a dependent checks out the same branch', async () => {
    const repo = temporaryDirectory();
    const run = (...args: string[]) => execFileSync('git', ['-C', repo, ...args]);
    run('init', '-q');
    run('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    run('branch', 'probe');
    const checkout = 'git worktree add -q "$NODE_SCRATCH_DIR/wt" probe';
    const result = await dryRunWorkflow({
      cwd: repo,
      execCode: true,
      workflow: makeTestWorkflow({
        name: 'scratch-same-branch',
        nodes: [
          { id: 'first', bash: checkout },
          { id: 'second', bash: checkout, depends_on: ['first'] },
        ],
      }),
    });
    expect(result.outcome).toBe('completed');
    expect(String(run('worktree', 'list', '--porcelain')).match(/^worktree /gm)).toHaveLength(1);
  });

  test('gives executed code the commit the simulation started from', async () => {
    const repo = temporaryDirectory();
    const git = (...args: string[]) =>
      String(
        execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args])
      );
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'init');
    const start = git('rev-parse', 'HEAD').trim();
    const result = await dryRunWorkflow({
      cwd: repo,
      execCode: true,
      workflow: makeTestWorkflow({
        name: 'start-commit',
        nodes: [
          {
            id: 'change',
            bash: 'git -c user.name=t -c user.email=t@t commit -q --allow-empty -m work',
          },
          {
            id: 'later',
            bash: 'echo "$RUN_START_COMMIT|${RUN_START_COMMIT}"',
            depends_on: ['change'],
          },
        ],
      }),
    });
    expect(git('rev-parse', 'HEAD').trim()).not.toBe(start);
    expect(result.trace.find(entry => entry.nodeId === 'later')?.output).toBe(`${start}|${start}`);
  });

  test('refuses a stubbed script whose resolved file disagrees with its runtime', async () => {
    const cwd = temporaryDirectory();
    mkdirSync(join(cwd, '.archon', 'scripts'), { recursive: true });
    const marker = join(cwd, 'check-ran');
    writeFileSync(
      join(cwd, '.archon', 'scripts', 'check.ts'),
      `await Bun.write(${JSON.stringify(marker)}, 'x')`
    );
    const result = await dryRunWorkflow({
      cwd,
      workflow: makeTestWorkflow({
        name: 'chosen-script',
        nodes: [
          { id: 'choose', bash: 'echo check' },
          { id: 'run', script: '$choose.output', runtime: 'uv', depends_on: ['choose'] },
        ],
      }),
      stubs: { choose: 'check', run: 'stubbed' },
    });
    expect(result.trace.find(entry => entry.nodeId === 'run')).toMatchObject({ state: 'failed' });
    expect(existsSync(marker)).toBe(false);
  });

  test('checks only the selected script, not unrelated duplicate names', async () => {
    const cwd = temporaryDirectory();
    const scripts = join(cwd, '.archon', 'scripts');
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(scripts, 'check.ts'), 'console.log("ok")');
    writeFileSync(join(scripts, 'unrelated.ts'), '');
    writeFileSync(join(scripts, 'unrelated.py'), '');
    const runWith = (runtime: 'bun' | 'uv') =>
      dryRunWorkflow({
        cwd,
        workflow: makeTestWorkflow({
          name: 'chosen-script',
          nodes: [
            { id: 'choose', bash: 'echo check' },
            { id: 'run', script: '$choose.output', runtime, depends_on: ['choose'] },
          ],
        }),
        stubs: { choose: 'check', run: 'stubbed' },
      });
    const matching = await runWith('bun');
    expect(matching.trace.find(entry => entry.nodeId === 'run')).toMatchObject({
      state: 'stubbed',
    });
    const mismatched = await runWith('uv');
    expect(mismatched.trace.find(entry => entry.nodeId === 'run')).toMatchObject({
      state: 'failed',
      reason:
        "Node 'run' declares runtime 'uv', but named script 'check' is check.ts, which runs with 'bun'. Set the node's runtime to 'bun', or name a .py script.",
    });
  });

  test('executes bash only with execCode and captures failures', async () => {
    const success = makeTestWorkflow({
      name: 'bash-ok',
      nodes: [{ id: 'code', bash: 'printf hello' }],
    });
    const successResult = await dryRunWorkflow({
      workflow: success,
      execCode: true,
    });
    expect(successResult).toMatchObject({ outcome: 'completed', summary: 'hello' });
    expect(successResult.trace[0]).toMatchObject({
      state: 'completed',
      reason: 'executed locally',
    });

    const failure = makeTestWorkflow({
      name: 'bash-fail',
      nodes: [{ id: 'code', bash: 'echo nope >&2; exit 7' }],
    });
    const failureResult = await dryRunWorkflow({
      workflow: failure,
      execCode: true,
    });
    expect(failureResult.outcome).toBe('failed');
    expect(failureResult.trace[0]).toMatchObject({
      state: 'failed',
      reason: `Bash node 'code' failed [exit 7] running '${git.resolveBashPath()}': nope`,
    });
  });

  test('a pause still stops later code in the same layer', async () => {
    const result = await dryRunWorkflow({
      cwd: temporaryDirectory(),
      execCode: true,
      workflow: makeTestWorkflow({
        name: 'paused-layer',
        nodes: [
          { id: 'hold', wait: { attention: 'Continue?' } },
          { id: 'left', bash: 'echo left' },
          { id: 'right', bash: 'echo right' },
        ],
      }),
    });
    expect(result.trace.map(entry => entry.nodeId)).toEqual(['hold']);
  });

  test('shares the live output limit: the limit completes, past it fails naming it', async () => {
    // A small limit, so the overflow does not take a 64 MiB write.
    const limitBytes = 64 * 1024;
    const original = subprocess.runSubprocess;
    const spy = spyOn(subprocess, 'runSubprocess').mockImplementation(
      (context, cmd, args, options) =>
        original(context, cmd, args, { ...options, outputLimitBytes: limitBytes })
    );
    const produce = (bytes: number) =>
      makeTestWorkflow({
        name: 'bash-large',
        nodes: [{ id: 'producer', bash: `head -c ${bytes} /dev/zero | tr '\\0' x` }],
      });
    try {
      expect(
        (await dryRunWorkflow({ workflow: produce(limitBytes), execCode: true })).outcome
      ).toBe('completed');

      const overflow = await dryRunWorkflow({ workflow: produce(limitBytes + 1), execCode: true });
      expect(overflow.outcome).toBe('failed');
      const reason = overflow.trace[0]?.reason ?? '';
      expect(reason).toContain("Bash node 'producer'");
      expect(reason).toContain('[error ERR_CHILD_PROCESS_STDIO_MAXBUFFER]');
      expect(reason).toContain(String(limitBytes));
      expect(reason).not.toContain('xxxx');
    } finally {
      spy.mockRestore();
    }
  });

  test.each([
    ['stdout only', 'printf stdout-tail', 'stdout-tail'],
    ['both streams', 'printf stdout-tail; printf stderr-tail >&2', 'stderr-tail'],
  ])('reports sanitized bash failures with %s', async (_name, output, diagnostic) => {
    const code = `# inline-body-marker\n${output}; exit 7`;
    const result = await dryRunWorkflow({
      workflow: makeTestWorkflow({ name: 'bash-diagnostic', nodes: [{ id: 'code', bash: code }] }),
      execCode: true,
    });
    expect(result.outcome).toBe('failed');
    expect(result.trace[0]?.state).toBe('failed');
    const reason = result.trace[0]?.reason;
    expect(reason).toContain('stdout-tail');
    expect(reason).toContain(diagnostic);
    expect(reason).toContain('[exit 7]');
    expect(reason).not.toContain('inline-body-marker');
    expect(reason).not.toContain('Command failed:');
  });

  test('reports sanitized inline script failures with capped stream tails', async () => {
    const result = await dryRunWorkflow({
      workflow: makeTestWorkflow({
        name: 'script-diagnostic',
        nodes: [
          {
            id: 'code',
            runtime: 'bun',
            script: `// inline-body-marker
console.log('x'.repeat(5000) + 'stdout-tail');
console.error('y'.repeat(5000) + 'stderr-tail');
process.exit(9);`,
          },
        ],
      }),
      execCode: true,
    });
    expect(result.outcome).toBe('failed');
    expect(result.trace[0]?.state).toBe('failed');
    const reason = result.trace[0]?.reason;
    expect(reason).toContain("Script node 'code' failed [exit 9]");
    expect(reason).toContain('[stdout]');
    expect(reason).toContain('stdout-tail');
    expect(reason).toContain('[stderr]');
    expect(reason).toContain('stderr-tail');
    expect(reason).not.toContain('inline-body-marker');
    expect(reason).not.toContain('Command failed:');
    expect(reason?.length).toBeLessThan(2100);
  });

  test.each([
    ['silent Bash', 'sh', '# inline-body-marker\nexit 7'],
    ['silent Bun', 'bun', '// inline-body-marker\nprocess.exit(7);'],
    ['silent Python', 'uv', '# inline-body-marker\nimport sys\nsys.exit(7)'],
  ] as const)('reports no diagnostic output for %s', async (_name, runtime, script) => {
    const result = await dryRunWorkflow({
      workflow: makeTestWorkflow({
        name: 'silent-script',
        nodes: [{ id: 'code', ...(runtime === 'sh' ? { bash: script } : { runtime, script }) }],
      }),
      config: {
        assistant: undefined,
        assistants: { claude: {}, codex: {} },
        commands: {},
        protectedCredentialValues: ['failed'],
      },
      execCode: true,
    });
    expect(result.outcome).toBe('failed');
    expect(result.trace[0]).toMatchObject({
      state: 'failed',
      reason: `${runtime === 'sh' ? 'Bash' : 'Script'} node 'code' failed [exit 7] running '${runtime === 'sh' ? git.resolveBashPath() : runtime}': no diagnostic output`,
    });
  });

  test.each(['bun', 'uv'] as const)(
    'suppresses the named %s invocation after redaction',
    async runtime => {
      const cwd = temporaryDirectory();
      const dir = join(cwd, '.archon', 'scripts');
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, runtime === 'bun' ? 'silent.ts' : 'silent.py'),
        runtime === 'bun'
          ? '// private-body\nprocess.exit(7);'
          : '# private-body\nimport sys\nsys.exit(7)'
      );
      const result = await dryRunWorkflow({
        workflow: makeTestWorkflow({
          name: 'silent-named',
          nodes: [{ id: 'code', runtime, script: 'silent' }],
        }),
        cwd,
        config: {
          assistant: undefined,
          assistants: { claude: {}, codex: {} },
          commands: {},
          protectedCredentialValues: ['failed'],
        },
        execCode: true,
      });
      expect(result.outcome).toBe('failed');
      expect(result.trace[0]?.reason).toBe(
        `Script node 'code' failed [exit 7] running '${runtime}': no diagnostic output`
      );
    }
  );

  test.each([
    ['sh', 'ENOENT', 'bash executable not found'],
    ['sh', 'ENOTDIR', 'bash executable not found'],
    ['sh', 'EACCES', 'permission denied'],
    ['bun', 'ENOENT', "'bun' executable not found in PATH"],
    ['bun', 'EACCES', 'permission denied'],
    ['uv', 'ENOENT', "'uv' executable not found in PATH"],
    ['uv', 'EACCES', 'permission denied'],
  ] as const)('classifies %s spawn %s', async (runtime, code, diagnostic) => {
    const spawn = spyOn(subprocess, 'execOwnedProcessGroup').mockRejectedValueOnce(
      Object.assign(new Error('spawn failure'), { code })
    );
    try {
      const result = await dryRunWorkflow({
        workflow: makeTestWorkflow({
          name: 'spawn-error',
          nodes: [
            {
              id: 'code',
              ...(runtime === 'sh' ? { bash: 'exit 7' } : { runtime, script: 'exit(7);' }),
            },
          ],
        }),
        execCode: true,
      });
      expect(result.outcome).toBe('failed');
      expect(result.trace[0]?.reason).toContain(diagnostic);
      expect(result.trace[0]?.reason).not.toContain('[exit');
    } finally {
      spawn.mockRestore();
    }
  });

  test('an executed script imports the archon:script module', async () => {
    const result = await dryRunWorkflow({
      workflow: makeTestWorkflow({
        name: 'script-api',
        nodes: [
          {
            id: 'code',
            runtime: 'bun',
            script: "import { emit, runId } from 'archon:script';\nemit({ run: runId() });",
          },
        ],
      }),
      execCode: true,
    });
    expect(result).toMatchObject({ outcome: 'completed', summary: '{"run":"dry-run"}' });
  });

  // On Linux (the CI test job) an env string over 128 KiB fails execve with E2BIG; this is
  // the spawn that failed before large values were delivered by file.
  test('a node spawns with an input over the env limit, and a literal shell read is refused', async () => {
    const big = 'x'.repeat(200_000);
    const result = await dryRunWorkflow({
      workflow: makeTestWorkflow({
        name: 'large-input',
        inputs: { big: { required: true } },
        nodes: [
          {
            id: 'reads',
            runtime: 'bun',
            script:
              "import { emit, input } from 'archon:script';\nemit({ length: input('big').length });",
          },
          {
            id: 'literal',
            bash: 'echo "${#INPUTS_BIG}"',
            retry: { max_attempts: 2, on_error: 'all' },
          },
        ],
      }),
      inputs: { big },
      execCode: true,
    });
    const trace = (id: string) => result.trace.find(entry => entry.nodeId === id);
    expect(trace('reads')).toMatchObject({ state: 'completed', output: '{"length":200000}' });
    // Refused before anything ran, so its `retry:` never sees it.
    expect(trace('literal')).toMatchObject({ state: 'failed', attempts: 1 });
    expect(trace('literal')?.reason).toContain(
      "Node 'literal' (bash line 1) reads input 'big' (INPUTS_BIG) from the environment, but this value is 200000 bytes"
    );
  });

  // The documented bash read, exactly as the reference and the refusal message give it.
  test.each([5, 200_000])('a bash node reads a %i-byte input whole from its file', async size => {
    const result = await dryRunWorkflow({
      workflow: makeTestWorkflow({
        name: 'file-read',
        inputs: { plan: { required: true } },
        nodes: [
          {
            id: 'read',
            bash: 'plan="$(cat "$(jq -r .INPUTS_PLAN <<<"$ARCHON_ENV_FILES")")"\necho "${#plan}"',
          },
        ],
      }),
      inputs: { plan: 'x'.repeat(size) },
      execCode: true,
    });
    expect(result).toMatchObject({ outcome: 'completed', summary: String(size) });
  });

  test.each([
    [
      'both inputs name it',
      { target_host: 'github.com', target_path: 'o/target' },
      '{"host":"github.com","path":"o/target"}',
    ],
    ['neither input is set, so there is none', {}, 'null'],
  ] as const)(
    "an executed script is told the run's repository when %s",
    async (_label, inputs, summary) => {
      const result = await dryRunWorkflow({
        workflow: {
          ...makeTestWorkflow({
            name: 'named-repository',
            inputs: { target_host: {}, target_path: {} },
            nodes: [
              {
                id: 'code',
                runtime: 'bun',
                script: "import { emit, repository } from 'archon:script';\nemit(repository());",
              },
            ],
          }),
          // The pack's own names for the inputs that carry its repository.
          pack: {
            key: 'factory',
            workflow: 'named-repository',
            source: 'project',
            forge: {
              operations: ['resolve'],
              repository: { host: 'target_host', path: 'target_path' },
            },
          },
        },
        inputs,
        execCode: true,
      });
      expect(result).toMatchObject({ outcome: 'completed', summary });
    }
  );

  test('reports a missing script runtime as a spawn failure', async () => {
    const result = await dryRunWorkflow({
      workflow: makeTestWorkflow({
        name: 'missing-runtime',
        nodes: [{ id: 'code', runtime: 'bun', script: 'process.exit(7);' }],
      }),
      config: {
        assistant: undefined,
        assistants: { claude: {}, codex: {} },
        commands: {},
        envVars: { PATH: '' },
      },
      execCode: true,
    });
    expect(result.outcome).toBe('failed');
    expect(result.trace[0]?.reason).toBe(
      "Script node 'code' failed: 'bun' executable not found in PATH"
    );
  });

  test('reports a timeout even when the subprocess wrote diagnostics', async () => {
    const result = await dryRunWorkflow({
      workflow: makeTestWorkflow({
        name: 'timeout-diagnostic',
        nodes: [{ id: 'code', bash: 'printf waiting; while :; do :; done', timeout: 100 }],
      }),
      execCode: true,
    });
    expect(result.outcome).toBe('failed');
    expect(result.trace[0]).toMatchObject({
      state: 'failed',
      reason: "Bash node 'code' timed out after 100ms",
    });
  });

  test('on_timeout: skip skips the step, and the next one runs', async () => {
    const result = await dryRunWorkflow({
      workflow: makeTestWorkflow({
        name: 'timeout-skip',
        nodes: [
          { id: 'slow', bash: 'sleep 20', timeout: 100, on_timeout: 'skip' },
          { id: 'next', bash: 'echo ran', depends_on: ['slow'], trigger_rule: 'all_done' },
        ],
      }),
      execCode: true,
    });
    expect(result).toMatchObject({ outcome: 'completed', summary: 'ran' });
    expect(result.trace[0]).toMatchObject({
      nodeId: 'slow',
      state: 'skipped',
      reason: 'timeout',
      cause: { kind: 'timeout' },
    });
  });

  test.skipIf(process.platform === 'win32')('a timeout ends what the step started', async () => {
    const cwd = temporaryDirectory();
    await dryRunWorkflow({
      cwd,
      workflow: makeTestWorkflow({
        name: 'timeout-tree',
        nodes: [
          {
            id: 'slow',
            bash: 'sleep 30 >/dev/null 2>&1 & echo $! > child-pid; sleep 30',
            timeout: 500,
            on_timeout: 'skip',
          },
        ],
      }),
      execCode: true,
    });
    expect(processHasExited(Number(readFileSync(join(cwd, 'child-pid'), 'utf8')))).toBe(true);
  });

  test('a step and a loop check without a timeout have no limit', async () => {
    const spawn = spyOn(subprocess, 'execOwnedProcessGroup').mockResolvedValue({
      stdout: '',
      stderr: '',
    });
    try {
      const result = await dryRunWorkflow({
        workflow: makeTestWorkflow({
          name: 'no-limit',
          nodes: [
            { id: 'step', bash: 'echo done' },
            {
              id: 'review',
              depends_on: ['step'],
              loop: {
                max_iterations: 1,
                until_bash: 'true',
                nodes: [{ id: 'turn', prompt: 'review' }],
              },
            },
          ],
        }),
        stubs: { turn: 'authored' },
        execCode: true,
      });
      expect(result.outcome).toBe('completed');
      expect(spawn.mock.calls.map(([, , options]) => options.timeout)).toEqual([
        undefined,
        undefined,
      ]);
    } finally {
      spawn.mockRestore();
    }
  });

  describe('the listings a step reads', () => {
    const reads = {
      id: 'reads',
      trigger_rule: 'all_done' as const,
      bash: [
        'test "$(printenv NODE_OUTCOMES_FILE)" = "$NODE_OUTCOMES_FILE"',
        'test "$(printenv TYPED_ARTIFACTS_FILE)" = "$TYPED_ARTIFACTS_FILE"',
        'cp "$NODE_OUTCOMES_FILE" outcomes.json',
        'cp "$TYPED_ARTIFACTS_FILE" typed.json',
      ].join(' && '),
    };

    function listingAt(cwd: string) {
      return nodeOutcomesListingSchema.parse(
        JSON.parse(readFileSync(join(cwd, 'outcomes.json'), 'utf8'))
      );
    }

    function rounds(nodes: unknown[]) {
      return { id: 'rounds', loop: { max_iterations: 1, until_bash: 'true', nodes } };
    }

    test('names the failed loop body before its group without reordering the listing', async () => {
      const cwd = temporaryDirectory();
      await dryRunWorkflow({
        cwd,
        execCode: true,
        workflow: makeTestWorkflow({
          name: 'loop-failure',
          nodes: [rounds([{ id: 'work', bash: 'exit 1' }]), { ...reads, depends_on: ['rounds'] }],
        }),
      });
      const listing = listingAt(cwd);
      expect(listing.nodes).toEqual([
        { node_id: 'rounds', state: 'failed', error: 'Loop body failed at iteration 1' },
        { node_id: 'reads', state: 'running' },
        {
          node_id: 'rounds.work',
          state: 'failed',
          loop_group_path: [{ groupId: 'rounds', iteration: 1 }],
          error: `Bash node 'work' failed [exit 1] running '${git.resolveBashPath()}': no diagnostic output`,
        },
      ]);
      expect(listing.first_failed_node).toBe('rounds.work');
    });

    /** Bash that waits until `condition` holds, or gives up so that a regression fails its test. */
    const waitUntil = (condition: string) =>
      `while ! { ${condition}; } && [ $SECONDS -lt 10 ]; do sleep 0.05; done`;

    /** Bash that lets a peer wait with `hasEnded` until the node `id` it runs for has ended. */
    const announce = (id: string) => `printf %s "$NODE_SCRATCH_DIR" > "$STATE_DIR/${id}.scratch"`;

    /** A node's scratch directory is removed only after its end is traced and a failure recorded. */
    const hasEnded = (id: string) =>
      `[ -s "$STATE_DIR/${id}.scratch" ] && [ ! -e "$(cat "$STATE_DIR/${id}.scratch")" ]`;

    const steps = [
      { id: 'slow', bash: `${waitUntil(hasEnded('fast'))}; exit 1` },
      { id: 'fast', bash: `${announce('fast')}; exit 1` },
    ];

    test.each([false, true])('names the first parallel failure (in loop: %s)', async inLoop => {
      const cwd = temporaryDirectory();
      await dryRunWorkflow({
        cwd,
        execCode: true,
        workflow: makeTestWorkflow({
          name: 'parallel-failures',
          nodes: inLoop
            ? [rounds(steps), { ...reads, depends_on: ['rounds'] }]
            : [...steps, { ...reads, depends_on: ['slow', 'fast'] }],
        }),
      });
      const listing = listingAt(cwd);
      const prefix = inLoop ? 'rounds.' : '';
      const failures = listing.nodes.filter(node => node.state === 'failed');
      expect(failures.map(node => node.node_id)).toEqual([
        ...(inLoop ? ['rounds'] : []),
        `${prefix}slow`,
        `${prefix}fast`,
      ]);
      expect(listing.first_failed_node).toBe(`${prefix}fast`);
    });

    test('a wait in the same layer keeps checkout-guarded steps sequential', async () => {
      const guarded = ['first', 'second'].map(id => ({
        id,
        bash: 'exit 1',
        mutates_checkout: false,
      }));
      // Read as `second` is admitted, before anything is awaited: in parallel nothing has failed yet.
      const failedBeforeSecond: (string | null)[] = [];
      const original = execution.simulatedExecution;
      const admitted = spyOn(execution, 'simulatedExecution').mockImplementation(
        (node, ctx, invocation) => {
          if (node.id === 'second') failedBeforeSecond.push(ctx.nodeOutcomes.firstFailedNode);
          return original(node, ctx, invocation);
        }
      );
      try {
        await dryRunWorkflow({
          cwd: temporaryDirectory(),
          execCode: true,
          workflow: makeTestWorkflow({
            name: 'mixed-guards',
            nodes: [rounds([...guarded, { id: 'hold', wait: { attention: 'Continue?' } }])],
          }),
        });
      } finally {
        admitted.mockRestore();
      }
      expect(failedBeforeSecond).toEqual(['rounds.first']);
    });

    test('keeps the first simulated failure after an all_done join accepts it', async () => {
      const cwd = temporaryDirectory();
      const workflow = makeTestWorkflow({
        name: 'simulated-failures',
        nodes: [
          { id: 'later', prompt: 'later', depends_on: ['join'] },
          { id: 'first', prompt: 'first' },
          { id: 'join', prompt: 'join', depends_on: ['first'], trigger_rule: 'all_done' },
          { ...reads, depends_on: ['later'] },
        ],
      });
      const stubs = { join: 'accepted' };
      const preview = await dryRunWorkflow({
        cwd,
        workflow,
        stubs: { ...stubs, reads: 'preview' },
      });
      expect(preview.trace.map(({ nodeId, state }) => [nodeId, state])).toEqual([
        ['first', 'failed'],
        ['join', 'stubbed'],
        ['later', 'failed'],
        ['reads', 'stubbed'],
      ]);
      await dryRunWorkflow({ cwd, workflow, stubs, execCode: true });
      expect(listingAt(cwd).first_failed_node).toBe('first');
    });

    test('latches first_failed_node only after a retried step ends its final attempt', async () => {
      const cwd = temporaryDirectory();
      const recovered = makeTestWorkflow({
        name: 'retried-recovers',
        nodes: [
          {
            id: 'flaky',
            retry: { max_attempts: 1, on_error: 'all' },
            bash: 'printf x >> "$STATE_DIR/flaky.ran"; test "$(cat "$STATE_DIR/flaky.ran")" = xx && echo recovered',
          },
          {
            id: 'slow-fail',
            bash: `${waitUntil('[ "$(cat "$STATE_DIR/flaky.ran")" = xx ]')}; exit 1`,
          },
          { ...reads, depends_on: ['flaky', 'slow-fail'] },
        ],
      });
      await dryRunWorkflow({ cwd, workflow: recovered, execCode: true });
      expect(listingAt(cwd).first_failed_node).toBe('slow-fail');

      const exhaustedCwd = temporaryDirectory();
      const exhausted = makeTestWorkflow({
        name: 'retried-exhausts',
        nodes: [
          {
            id: 'retrying',
            retry: { max_attempts: 1, on_error: 'all' },
            bash: `printf x >> "$STATE_DIR/retry.ran"; if [ "$(cat "$STATE_DIR/retry.ran")" = xx ]; then ${waitUntil(hasEnded('peer'))}; fi; exit 1`,
          },
          {
            id: 'peer',
            bash: `${waitUntil('[ "$(cat "$STATE_DIR/retry.ran")" = xx ]')}; ${announce('peer')}; exit 1`,
          },
          { ...reads, depends_on: ['retrying', 'peer'] },
        ],
      });
      await dryRunWorkflow({ cwd: exhaustedCwd, workflow: exhausted, execCode: true });
      expect(listingAt(exhaustedCwd).first_failed_node).toBe('peer');
    });

    test('names a guarded parallel sibling when one mutates_checkout: false step writes', async () => {
      const repo = temporaryDirectory();
      const run = (...args: string[]) => execFileSync('git', ['-C', repo, ...args]);
      run('init', '-q');
      run(
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@t',
        'commit',
        '-q',
        '--allow-empty',
        '-m',
        'init'
      );
      const result = await dryRunWorkflow({
        cwd: repo,
        execCode: true,
        workflow: makeTestWorkflow({
          name: 'guarded-parallel-sibling',
          nodes: [
            {
              id: 'reader',
              bash: `touch "$STATE_DIR/reading"; ${waitUntil('[ -e stray.txt ]')}; echo ok`,
              mutates_checkout: false,
            },
            {
              id: 'writer',
              bash: `${waitUntil('[ -e "$STATE_DIR/reading" ]')}; echo x > stray.txt`,
              mutates_checkout: false,
            },
            { ...reads, depends_on: ['reader', 'writer'] },
          ],
        }),
      });
      const readerTrace = result.trace.find(({ nodeId }) => nodeId === 'reader');
      const writerTrace = result.trace.find(({ nodeId }) => nodeId === 'writer');
      expect(writerTrace?.state).toBe('failed');
      expect(readerTrace?.state).toBe('failed');
      expect(readerTrace?.reason).toContain('`stray.txt`');
      expect(readerTrace?.reason).toContain('a guarded sibling in its parallel layer (`writer`)');
      const readerOutcome = listingAt(repo).nodes.find(({ node_id }) => node_id === 'reader');
      expect(readerOutcome?.state).toBe('failed');
      if (readerOutcome?.state === 'failed') {
        expect(readerOutcome.error).toContain('a guarded sibling in its parallel layer (`writer`)');
      }
    });

    test('runs parallel steps concurrently across a non-halting loop group and keeps file order', async () => {
      const cwd = temporaryDirectory();
      await dryRunWorkflow({
        cwd,
        execCode: true,
        workflow: makeTestWorkflow({
          name: 'parallel-across-loop-group',
          nodes: [
            steps[0],
            {
              id: 'mid',
              loop: {
                max_iterations: 1,
                until_bash: 'true',
                nodes: [{ id: 'work', bash: 'echo ok' }],
              },
            },
            steps[1],
            { ...reads, depends_on: ['slow', 'mid', 'fast'] },
          ],
        }),
      });
      const listing = listingAt(cwd);
      expect(listing.first_failed_node).toBe('fast');
      expect(listing.nodes.map(node => node.node_id)).toEqual([
        'slow',
        'mid',
        'fast',
        'reads',
        'mid.work',
      ]);
    });

    test('runs parallel steps concurrently across a stubbed child workflow and keeps file order', async () => {
      const cwd = temporaryDirectory();
      await dryRunWorkflow({
        cwd,
        execCode: true,
        stubs: { child: 'child ok' },
        workflow: makeTestWorkflow({
          name: 'parallel-across-child-workflow',
          nodes: [
            steps[0],
            { id: 'child', workflow: 'child-wf' },
            steps[1],
            { ...reads, depends_on: ['slow', 'child', 'fast'] },
          ],
        }),
      });
      const listing = listingAt(cwd);
      expect(listing.first_failed_node).toBe('fast');
      expect(listing.nodes.map(node => node.node_id)).toEqual(['slow', 'child', 'fast', 'reads']);
      expect(listing.nodes.find(node => node.node_id === 'child')?.state).toBe('completed');
    });

    test.each([
      ['before', true],
      ['after', false],
    ])(
      'reports a failing loop-group body before a slower failing sibling (group %s slow)',
      async (_order, groupFirst) => {
        const cwd = temporaryDirectory();
        const failingGroup = rounds([{ id: 'work', bash: `${announce('work')}; exit 1` }]);
        const slowStep = { id: 'slow', bash: `${waitUntil(hasEnded('work'))}; exit 1` };
        const layer = groupFirst ? [failingGroup, slowStep] : [slowStep, failingGroup];
        await dryRunWorkflow({
          cwd,
          execCode: true,
          workflow: makeTestWorkflow({
            name: `failing-group-beside-slow-${_order}`,
            nodes: [...layer, { ...reads, depends_on: ['rounds', 'slow'] }],
          }),
        });
        const listing = listingAt(cwd);
        expect(listing.first_failed_node).toBe('rounds.work');
        expect(listing.nodes.map(node => node.node_id)).toEqual([
          ...(groupFirst ? ['rounds', 'slow'] : ['slow', 'rounds']),
          'reads',
          'rounds.work',
        ]);
      }
    );

    const sharedIds = { first: ['a', 'b'], second: ['b', 'a'] };
    const withWaits = { first: ['work', 'hold'], second: ['work', 'hold'] };
    const firstWaits = { first: ['a', 'hold'], second: ['a', 'b'] };
    test.each([
      ['at the top level', 'first', sharedIds],
      ['at the top level', 'second', sharedIds],
      ['nested', 'first', sharedIds],
      ['nested', 'second', sharedIds],
      ['nested, each with a wait', 'first', withWaits],
      ['nested, each with a wait', 'second', withWaits],
      // `second` cannot end last here: a group with a wait starts after its peers without one.
      ['nested, the first with a wait', 'first', firstWaits],
    ] as const)(
      'lists two loop groups %s in file order when %s ends last',
      async (place, last, bodies) => {
        const cwd = temporaryDirectory();
        const nested = place !== 'at the top level';
        const early = last === 'first' ? 'second' : 'first';
        // The steps of the group that ends last wait for their namesakes in the other, and its
        // completion check waits until the other group has ended.
        const group = (id: 'first' | 'second') => ({
          id,
          loop: {
            max_iterations: 1,
            until_bash: id === last ? waitUntil(hasEnded(early)) : announce(id),
            nodes: bodies[id].map(step => {
              if (step === 'hold') return { id: step, wait: { attention: 'Continue?' } };
              const ran = `"$STATE_DIR/${step}.ran"`;
              return { id: step, bash: id === last ? waitUntil(`[ -e ${ran} ]`) : `touch ${ran}` };
            }),
          },
        });
        const groups = [group('first'), group('second')];
        const result = await dryRunWorkflow({
          cwd,
          execCode: true,
          stubs: bodies === sharedIds ? {} : { hold: { text: 'ok' } },
          workflow: makeTestWorkflow({
            name: 'two-concurrent-loop-groups',
            nodes: nested
              ? [rounds(groups), { ...reads, depends_on: ['rounds'] }]
              : [...groups, { ...reads, depends_on: ['first', 'second'] }],
          }),
        });
        const ended = result.trace.map(({ nodeId }) => nodeId);
        expect(ended.filter(id => id === 'first' || id === 'second')).toEqual([early, last]);

        const prefix = nested ? 'rounds.' : '';
        const groupIds = [`${prefix}first`, `${prefix}second`];
        const listed = listingAt(cwd).nodes.map(node => node.node_id);
        expect(listed.filter(id => groupIds.includes(id))).toEqual(groupIds);
        expect(listed.filter(id => groupIds.some(groupId => id.startsWith(`${groupId}.`)))).toEqual(
          [
            ...bodies.first.map(step => `${prefix}first.${step}`),
            ...bodies.second.map(step => `${prefix}second.${step}`),
          ]
        );
      }
    );

    test('lists a wait in a loop group in file order between the steps that run before it', async () => {
      const cwd = temporaryDirectory();
      await dryRunWorkflow({
        cwd,
        execCode: true,
        stubs: { hold: { text: 'ok' } },
        workflow: makeTestWorkflow({
          name: 'wait-between-steps',
          nodes: [
            rounds([
              { id: 'one', bash: 'true' },
              { id: 'hold', wait: { attention: 'Continue?' } },
              { id: 'two', bash: 'true' },
            ]),
            { ...reads, depends_on: ['rounds'] },
          ],
        }),
      });
      expect(listingAt(cwd).nodes.map(node => node.node_id)).toEqual([
        'rounds',
        'reads',
        'rounds.one',
        'rounds.hold',
        'rounds.two',
      ]);
    });

    test('hold stubbed, failed and executed steps, in its text and its environment', async () => {
      const cwd = temporaryDirectory();
      const result = await dryRunWorkflow({
        cwd,
        workflow: makeTestWorkflow({
          name: 'step-listings',
          nodes: [
            {
              id: 'judge',
              prompt: 'judge',
              output_type: 'judgment',
              output_format: { type: 'object', properties: { ok: { type: 'boolean' } } },
            },
            { id: 'broken', bash: 'exit 3' },
            {
              id: 'rounds',
              loop: {
                max_iterations: 1,
                until_bash: 'true',
                nodes: [
                  {
                    id: 'body',
                    bash: `echo '{"a":1}'`,
                    output_format: { type: 'object', properties: { a: { type: 'number' } } },
                  },
                ],
              },
            },
            { ...reads, depends_on: ['judge', 'broken', 'rounds'] },
            {
              id: 'script',
              depends_on: ['reads'],
              runtime: 'bun',
              script:
                "import { outcomes } from 'archon:script';\nconsole.log(outcomes().first_failed_node);",
            },
          ],
        }),
        stubs: { judge: { ok: true } },
        execCode: true,
      });
      const entry = (id: string) => result.trace.find(({ nodeId }) => nodeId === id);
      expect(entry('reads')?.state).toBe('completed');
      expect(entry('script')?.output).toBe('broken');
      const { nodes } = listingAt(cwd);
      expect(nodes).toMatchObject([
        { node_id: 'judge', state: 'completed', output: { ok: true } },
        { node_id: 'broken', state: 'failed' },
        { node_id: 'rounds', state: 'completed', output: { a: 1 } },
        { node_id: 'reads', state: 'running' },
        { node_id: 'script', state: 'pending' },
        { node_id: 'rounds.body', state: 'completed', output: { a: 1 } },
      ]);
      const typed = nodeArtifactsListingSchema.parse(
        JSON.parse(readFileSync(join(cwd, 'typed.json'), 'utf8'))
      );
      expect(typed.artifactsByType.judgment?.map(({ nodeId }) => nodeId)).toEqual(['judge']);
    });

    test('list the value, the skip reason and the running groups a run lists', async () => {
      const cwd = temporaryDirectory();
      const result = await dryRunWorkflow({
        cwd,
        workflow: makeTestWorkflow({
          name: 'listing-entries',
          nodes: [
            { id: 'child', workflow: 'other' },
            { id: 'children', workflow: 'other', fan_out: { items: '["a"]' } },
            { id: 'plain', prompt: 'no declared format' },
            { id: 'slow', bash: 'sleep 20', timeout: 100, on_timeout: 'skip' },
            { id: 'off', bash: 'true', depends_on: ['plain'], when: "$plain.output == 'x'" },
            {
              id: 'wrapped',
              loop: {
                max_iterations: 1,
                until_bash: 'true',
                nodes: [{ id: 'free', prompt: 'no declared format' }],
              },
            },
            {
              id: 'outer',
              depends_on: ['child', 'children', 'plain', 'slow', 'off', 'wrapped'],
              trigger_rule: 'all_done',
              loop: {
                max_iterations: 1,
                until_bash: 'true',
                nodes: [
                  {
                    id: 'inner',
                    loop: { max_iterations: 1, until_bash: 'true', nodes: [reads] },
                  },
                ],
              },
            },
          ],
        }),
        stubs: {
          child: { verdict: 'ok' },
          children: [{ verdict: 'ok' }],
          plain: { verdict: 'ok' },
          free: { verdict: 'ok' },
        },
        execCode: true,
      });
      expect(result.outcome).toBe('completed');
      const { nodes, first_failed_node } = listingAt(cwd);
      expect(first_failed_node).toBeNull();
      const outer = { groupId: 'outer', iteration: 1 };
      const inner = { groupId: 'inner', iteration: 1 };
      expect(nodes).toEqual([
        { node_id: 'child', state: 'completed', output: { verdict: 'ok' } },
        { node_id: 'children', state: 'completed', output: [{ verdict: 'ok' }] },
        { node_id: 'plain', state: 'completed' },
        { node_id: 'slow', state: 'skipped', reason: 'timeout', cause: { kind: 'timeout' } },
        {
          node_id: 'off',
          state: 'skipped',
          reason: 'when_condition',
          cause: { kind: 'condition', expr: "$plain.output == 'x'" },
        },
        { node_id: 'wrapped', state: 'completed' },
        { node_id: 'outer', state: 'running' },
        {
          node_id: 'wrapped.free',
          state: 'completed',
          loop_group_path: [{ groupId: 'wrapped', iteration: 1 }],
        },
        { node_id: 'outer.inner', state: 'running', loop_group_path: [outer] },
        { node_id: 'outer.inner.reads', state: 'running', loop_group_path: [outer, inner] },
      ]);
    });

    test('are withheld beside a generated placeholder', async () => {
      const withheldReason = (id: string) =>
        `$NODE_OUTCOMES_FILE and $TYPED_ARTIFACTS_FILE are empty for node '${id}' because these nodes have a generated placeholder as output: judge. Write a stub for each if the code reads either file`;
      const result = await dryRunWorkflow({
        cwd: temporaryDirectory(),
        workflow: makeTestWorkflow({
          name: 'withheld-listings',
          nodes: [
            { id: 'judge', prompt: 'judge' },
            { ...reads, depends_on: ['judge'] },
            {
              id: 'environment',
              depends_on: ['judge'],
              bash: 'printf "[%s]" "$(printenv NODE_OUTCOMES_FILE)"',
            },
            {
              id: 'api',
              depends_on: ['judge'],
              runtime: 'bun',
              script: "import { outcomes } from 'archon:script';\noutcomes();",
            },
          ],
        }),
        defaultStubs: true,
        execCode: true,
      });
      const entry = (id: string) => result.trace.find(({ nodeId }) => nodeId === id);
      expect(entry('reads')).toMatchObject({
        state: 'failed',
        reason: withheldReason('reads'),
      });
      expect(entry('environment')).toMatchObject({ state: 'completed', output: '[]' });
      expect(entry('api')?.state).toBe('failed');
      expect(entry('api')?.reason).toEndWith(withheldReason('api'));
    });
  });

  test('reports subprocess self-termination with the platform exit semantics', async () => {
    const result = await dryRunWorkflow({
      workflow: makeTestWorkflow({
        name: 'signal-diagnostic',
        nodes: [{ id: 'code', runtime: 'bun', script: 'process.kill(process.pid, "SIGTERM");' }],
      }),
      execCode: true,
    });
    expect(result.outcome).toBe('failed');
    expect(result.trace[0]?.state).toBe('failed');
    expect(result.trace[0]?.reason).toBe(
      process.platform === 'win32'
        ? "Script node 'code' failed [exit 1] running 'bun': no diagnostic output"
        : "Script node 'code' failed [signal SIGTERM] running 'bun': no diagnostic output"
    );
  });

  test.each([
    [
      null,
      'SIGTERM',
      "Script node 'code' failed [signal SIGTERM] running 'bun': no diagnostic output",
    ],
    [1, null, "Script node 'code' failed [exit 1] running 'bun': no diagnostic output"],
  ] as const)('reports termination code %s and signal %s', async (code, signal, reason) => {
    const script = 'process.kill(process.pid, "SIGTERM");';
    const spawn = spyOn(subprocess, 'execOwnedProcessGroup').mockRejectedValueOnce(
      Object.assign(new Error(`Command failed: bun -e ${script}`), {
        code,
        signal,
        stdout: '',
        stderr: '',
      })
    );
    try {
      const result = await dryRunWorkflow({
        workflow: makeTestWorkflow({
          name: 'termination-diagnostic',
          nodes: [{ id: 'code', runtime: 'bun', script }],
        }),
        execCode: true,
      });
      expect(result.outcome).toBe('failed');
      expect(result.trace[0]).toMatchObject({ state: 'failed', reason });
    } finally {
      spawn.mockRestore();
    }
  });

  test('executable bash dry runs reject NUL without executing a prefix', async () => {
    const result = await dryRunWorkflow({
      workflow: makeTestWorkflow({
        name: 'nul-bash',
        nodes: [{ id: 'code', bash: "printf before # '\0'\nexit 7" }],
      }),
      execCode: true,
    });
    expect(result.outcome).toBe('failed');
    expect(result.trace[0]).toMatchObject({
      state: 'failed',
      reason: expect.stringContaining('Bash source cannot contain NUL bytes'),
    });
  });

  test('executable bash dry runs deliver large inline values and stdin EOF', async () => {
    const value = '€'.repeat(32_000);
    const result = await dryRunWorkflow({
      workflow: makeTestWorkflow({
        name: 'large-bash',
        nodes: [
          { id: 'producer', prompt: 'produce' },
          {
            id: 'consumer',
            depends_on: ['producer'],
            bash: 'a=$producer.output; b=$producer.output; if IFS= read -r line; then exit 8; fi; printf \'%s%s\' "$a" "$b"',
          },
        ],
      }),
      execCode: true,
      stubs: { producer: value },
    });
    expect(result.outcome).toBe('completed');
    expect(result.summary).toBe(value + value);
  });

  test.each(['bash', 'script'] as const)(
    'delivers configured env with input and engine precedence to failed %s nodes',
    async kind => {
      expect(process.env.ARCHON_CONFIGURED_DIAGNOSTIC).toBeUndefined();
      const previous = process.env.ARCHON_ENV_PRECEDENCE;
      process.env.ARCHON_ENV_PRECEDENCE = 'host-value';
      try {
        const result = await dryRunWorkflow({
          workflow: makeTestWorkflow({
            name: 'configured-env',
            inputs: { value: { required: true } },
            nodes: [
              {
                id: 'code',
                ...(kind === 'bash'
                  ? {
                      bash: 'printf "stdout: %s %s %s %s" "$ARCHON_CONFIGURED_DIAGNOSTIC" "$ARCHON_ENV_PRECEDENCE" "$INPUTS_VALUE" "$WORKFLOW_ID"; printf "stderr: %s" "$ARCHON_CONFIGURED_DIAGNOSTIC" >&2; exit 7',
                    }
                  : {
                      runtime: 'bun',
                      script:
                        'console.log("stdout:", process.env.ARCHON_CONFIGURED_DIAGNOSTIC, process.env.ARCHON_ENV_PRECEDENCE, process.env.INPUTS_VALUE, process.env.WORKFLOW_ID); console.error("stderr:", process.env.ARCHON_CONFIGURED_DIAGNOSTIC); process.exit(7);',
                    }),
              },
            ],
          }),
          inputs: { value: 'input-value' },
          config: {
            assistant: undefined,
            assistants: { claude: {}, codex: {} },
            commands: {},
            envVars: {
              ARCHON_CONFIGURED_DIAGNOSTIC: 'configured-value',
              ARCHON_ENV_PRECEDENCE: 'project-value',
              INPUTS_VALUE: 'shadowed-input',
              WORKFLOW_ID: 'shadowed-engine',
            },
          },
          execCode: true,
        });
        expect(result.outcome).toBe('failed');
        expect(result.trace[0]).toMatchObject({ state: 'failed' });
        expect(result.trace[0]?.reason).toContain('[exit 7]');
        expect(result.trace[0]?.reason).toContain(
          'stdout: configured-value project-value input-value dry-run'
        );
        expect(result.trace[0]?.reason).toContain('stderr: configured-value');
      } finally {
        if (previous === undefined) delete process.env.ARCHON_ENV_PRECEDENCE;
        else process.env.ARCHON_ENV_PRECEDENCE = previous;
      }
    }
  );

  test('keeps a declared input named token readable in failed subprocess diagnostics', async () => {
    const result = await dryRunWorkflow({
      workflow: makeTestWorkflow({
        name: 'input-named-token',
        inputs: { token: { required: true } },
        nodes: [{ id: 'code', bash: 'printf "%s" "$INPUTS_TOKEN"; exit 7' }],
      }),
      inputs: { token: 'PROJ-12' },
      execCode: true,
    });
    expect(result.outcome).toBe('failed');
    expect(result.trace[0]).toMatchObject({ state: 'failed' });
    expect(result.trace[0]?.reason).toContain('[exit 7]');
    expect(result.trace[0]?.reason).toContain('PROJ-12');
  });

  test.each(['bash', 'script'] as const)(
    'redacts configured protected credentials from failed %s diagnostics',
    async kind => {
      const protectedValue = 'synthetic-protected-env-4353';
      const explicitValue = 'synthetic-explicit-value-4353';
      const previous = process.env.ARCHON_DIAGNOSTIC_ACCOUNT;
      delete process.env.ARCHON_DIAGNOSTIC_ACCOUNT;
      try {
        const result = await dryRunWorkflow({
          workflow: makeTestWorkflow({
            name: 'protected-credentials',
            inputs: { value: { required: true } },
            nodes: [
              {
                id: 'code',
                ...(kind === 'bash'
                  ? {
                      bash: 'printf "stdout: %s %s" "$ARCHON_DIAGNOSTIC_ACCOUNT" "$INPUTS_VALUE"; printf "stderr: %s %s" "$ARCHON_DIAGNOSTIC_ACCOUNT" "$INPUTS_VALUE" >&2; exit 7',
                    }
                  : {
                      runtime: 'bun',
                      script:
                        'console.log("stdout:", process.env.ARCHON_DIAGNOSTIC_ACCOUNT, process.env.INPUTS_VALUE); console.error("stderr:", process.env.ARCHON_DIAGNOSTIC_ACCOUNT, process.env.INPUTS_VALUE); process.exit(7);',
                    }),
              },
            ],
          }),
          inputs: { value: explicitValue },
          config: applyRunEnvironment(
            {
              assistant: undefined,
              assistants: { claude: {}, codex: {} },
              commands: {},
              protectedCredentialValues: [explicitValue],
            },
            { ARCHON_DIAGNOSTIC_ACCOUNT: protectedValue }
          ),
          execCode: true,
        });
        expect(result.outcome).toBe('failed');
        expect(result.trace[0]).toMatchObject({ state: 'failed' });
        expect(result.trace[0]?.reason).toContain('[exit 7]');
        expect(result.trace[0]?.reason).toContain('stdout: [REDACTED] [REDACTED]');
        expect(result.trace[0]?.reason).toContain('stderr: [REDACTED] [REDACTED]');
        expect(JSON.stringify(result)).not.toContain(protectedValue);
        expect(JSON.stringify(result)).not.toContain(explicitValue);
      } finally {
        if (previous === undefined) delete process.env.ARCHON_DIAGNOSTIC_ACCOUNT;
        else process.env.ARCHON_DIAGNOSTIC_ACCOUNT = previous;
      }
    }
  );

  test.each([
    ['config', { POSTHOG_HOST: 'https://repo.test' }, {}, undefined],
    ['stored project variables', {}, { POSTHOG_HOST: 'https://repo.test' }, undefined],
    ['the run config', {}, {}, { envVars: { POSTHOG_HOST: 'https://repo.test' } }],
  ])(
    'a script reads the POSTHOG_HOST that %s sets, with telemetry off for the archon it runs',
    async (_source, envVars, stored, layer) => {
      const result = await dryRunWorkflow({
        workflow: makeTestWorkflow({
          name: 'project-posthog',
          nodes: [
            {
              id: 'code',
              runtime: 'bun',
              script:
                "console.log(process.env.POSTHOG_HOST === 'https://repo.test', process.env.ARCHON_TELEMETRY_PARENT_OFF)",
            },
          ],
        }),
        config: applyRunEnvironment(
          {
            assistant: undefined,
            assistants: { claude: {}, codex: {} },
            commands: {},
            envVars,
          },
          stored,
          layer
        ),
        execCode: true,
      });
      expect(result).toMatchObject({ outcome: 'completed', summary: 'true 1' });
    }
  );

  test('redacts inherited credentials from output-contract diagnostics', async () => {
    const secret = 'synthetic-contract-credential-4353';
    const previous = process.env.ARCHON_DRY_RUN_TEST_SECRET;
    process.env.ARCHON_DRY_RUN_TEST_SECRET = secret;
    try {
      const result = await dryRunWorkflow({
        workflow: makeTestWorkflow({
          name: 'credential-contract',
          nodes: [
            {
              id: 'code',
              bash: 'printf "%s" "$ARCHON_DRY_RUN_TEST_SECRET"',
              output_format: { type: 'object' },
            },
          ],
        }),
        execCode: true,
      });
      expect(result.outcome).toBe('failed');
      expect(result.trace[0]?.reason).toContain('must be a single JSON document');
      expect(result.trace[0]?.reason).toContain('[REDACTED]');
      expect(JSON.stringify(result)).not.toContain(secret);
    } finally {
      if (previous === undefined) delete process.env.ARCHON_DRY_RUN_TEST_SECRET;
      else process.env.ARCHON_DRY_RUN_TEST_SECRET = previous;
    }
  });

  test('shows no secret in what executed code returned, and hands it on as written', async () => {
    // Shell text splits the `'` of an earlier output, and JSON in it has escaped the `"` first.
    const secret = `synthetic-it's-"output"-4353`;
    const result = await dryRunWorkflow({
      workflow: makeTestWorkflow({
        name: 'secret-output',
        nodes: [
          { id: 'say', bash: 'printf "got %s" "$PROJECT_VALUE"' },
          {
            id: 'compare',
            bash: '[ $say.output = "got $PROJECT_VALUE" ] && printf same',
            depends_on: ['say'],
          },
          {
            id: 'ask',
            depends_on: ['compare'],
            wait: { attention: 'Use $say.output?', labels: { seen: '$say.output' } },
          },
          {
            id: 'json',
            script: 'console.log(JSON.stringify({ password: process.env.PROJECT_VALUE }))',
            runtime: 'bun',
            depends_on: ['ask'],
          },
          { id: 'reads', bash: 'printf "%s" $json.output >/dev/null', depends_on: ['json'] },
          {
            id: 'listed',
            output_format: { type: 'object', properties: { seen: { type: 'string' } } },
            script: 'console.log(JSON.stringify({ seen: process.env.PROJECT_VALUE }))',
            runtime: 'bun',
            depends_on: ['reads'],
          },
          { id: 'listing', bash: 'cat "$NODE_OUTCOMES_FILE"', depends_on: ['listed'] },
          { id: 'last', bash: 'printf "%s" "$PROJECT_VALUE"', depends_on: ['listing'] },
        ],
      }),
      stubs: { ask: { text: 'yes' } },
      config: applyRunEnvironment(
        { assistant: undefined, assistants: { claude: {}, codex: {} }, commands: {} },
        { PROJECT_VALUE: secret }
      ),
      execCode: true,
    });
    const entry = (id: string) => result.trace.find(({ nodeId }) => nodeId === id);
    expect(entry('compare')).toMatchObject({ state: 'completed', output: 'same' });
    expect(entry('say')?.output).toBe('got [REDACTED]');
    expect(entry('ask')?.attentionAsk?.labels).toEqual({ seen: 'got [REDACTED]' });
    expect(entry('reads')?.resolvedText).toContain('{"password":"[REDACTED]"}');
    expect(entry('listing')?.output).toContain('"seen": "[REDACTED]"');
    expect(result.summary).toBe('[REDACTED]');
    for (const shown of [JSON.stringify(result), formatDryRunTrace(result)]) {
      expect(shown).not.toContain('synthetic-it');
      expect(shown).not.toContain('-4353');
    }
  });

  test('shows no secret a failure reason quotes, and keeps the exit code readable', async () => {
    const secret = 'synthetic-until-4353';
    const result = await dryRunWorkflow({
      workflow: makeTestWorkflow({
        name: 'quoted-secret',
        nodes: [
          { id: 'say', bash: 'printf "%s" "$PROJECT_VALUE"' },
          {
            id: 'code',
            bash: 'printf "flag=%s" "$FLAG"; exit 1',
            retry: { max_attempts: 1, on_error: 'all' },
          },
          { id: 'pause', depends_on: ['say'], wait: { until: '$say.output' } },
        ],
      }),
      stubs: { pause: { status: 'satisfied', waited_ms: 0 } },
      config: applyRunEnvironment(
        { assistant: undefined, assistants: { claude: {}, codex: {} }, commands: {} },
        { PROJECT_VALUE: secret, FLAG: '1' }
      ),
      execCode: true,
    });
    const reason = (id: string) => result.trace.find(({ nodeId }) => nodeId === id)?.reason;
    expect(reason('pause')).toContain("'[REDACTED]'");
    expect(formatDryRunTrace(result)).toContain('code (bash) [2 attempts]');
    expect(reason('code')).toContain('[exit 1]');
    expect(reason('code')).toContain('flag=[REDACTED]');
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  test('an option id that is a secret is masked in a result its schema still reads', async () => {
    const secret = 'synthetic-option-4353';
    const result = await dryRunWorkflow({
      workflow: makeTestWorkflow({
        name: 'secret-option',
        nodes: [
          {
            id: 'decide',
            bash: `printf '{"options":[{"id":"%s"},{"id":"hold"}],"take":{"option":"%s","why":"w"}}' "$PROJECT_VALUE" "$PROJECT_VALUE"`,
            output_format: {
              type: 'object',
              properties: {
                options: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: { id: { type: 'string' } },
                    required: ['id'],
                    additionalProperties: false,
                  },
                },
                take: {
                  type: 'object',
                  properties: { option: { type: 'string' }, why: { type: 'string' } },
                  required: ['option', 'why'],
                  additionalProperties: false,
                },
              },
              required: ['options', 'take'],
            },
          },
          {
            id: 'ask',
            depends_on: ['decide'],
            wait: {
              attention: 'Which?',
              form: 'select',
              options: '$decide.output.options',
              recommendation: '$decide.output.take',
            },
          },
        ],
      }),
      config: applyRunEnvironment(
        { assistant: undefined, assistants: { claude: {}, codex: {} }, commands: {} },
        { PROJECT_VALUE: secret }
      ),
      execCode: true,
    });
    expect(result.outcome).toBe('paused');
    const read = dryRunResultSchema.parse(JSON.parse(JSON.stringify(result)));
    expect(read.trace.at(-1)?.attentionAsk).toMatchObject({
      options: [{ id: '[REDACTED]' }, { id: 'hold' }],
      recommendation: { option: '[REDACTED]' },
    });
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  test('an executed code node is held to its output_format like a real run', async () => {
    const okSchema = {
      type: 'object',
      properties: { ok: { type: 'boolean' } },
      required: ['ok'],
    } as const;
    const run = (stdout: string) =>
      dryRunWorkflow({
        workflow: makeTestWorkflow({
          name: 'exec-contract',
          nodes: [
            { id: 'code', bash: `printf '%s' '${stdout}'`, output_format: okSchema },
            { id: 'next', depends_on: ['code'], bash: 'echo "$code_ok"' },
          ],
        }),
        execCode: true,
        stubs: { next: 'done' },
      });

    const bad = await run('{"ok":"yes"}');
    expect(bad.outcome).toBe('failed');
    expect(bad.trace[0]).toMatchObject({ state: 'failed' });
    expect(bad.trace[0]?.reason).toContain("Bash node 'code'");
    expect(bad.trace[0]?.reason).toContain('did not satisfy its declared output_format');

    const notJson = await run('nope');
    expect(notJson.trace[0]?.reason).toContain('must be a single JSON document');

    const good = await run('{"ok":true}');
    expect(good.outcome).toBe('completed');
    expect(good.trace[0]).toMatchObject({ state: 'completed', reason: 'executed locally' });
  });

  test('an artifact pointer is checked as in a run', async () => {
    const pointTo = (path: string) =>
      `printf '{"type":"archon_artifact","run_id":"%s","path":"%s"}' "$WORKFLOW_ID" ${path}`;
    const result = await dryRunWorkflow({
      workflow: makeTestWorkflow({
        name: 'pointers',
        // The two run side by side, so only one of them writes.
        nodes: [
          {
            id: 'report',
            bash: `echo text > "$ARTIFACTS_DIR/report.md"; ${pointTo('report.md')}`,
            output_format: { type: 'object' },
          },
          { id: 'missing', bash: pointTo('missing.md'), output_format: { type: 'object' } },
        ],
      }),
      execCode: true,
    });
    expect(result.trace.find(({ nodeId }) => nodeId === 'report')).toMatchObject({
      state: 'completed',
      reason: 'executed locally',
    });
    expect(result.trace.find(({ nodeId }) => nodeId === 'missing')?.reason).toContain(
      'refers to a file that does not exist'
    );
  });

  test('each attempt of a step is told its own attempt of one invocation', async () => {
    const cwd = temporaryDirectory();
    await dryRunWorkflow({
      workflow: makeTestWorkflow({
        name: 'attempts',
        nodes: [
          {
            id: 'code',
            bash: 'echo "$ARCHON_NODE_EXECUTION" >> told; exit 1',
            retry: { max_attempts: 1, on_error: 'all' },
          },
        ],
      }),
      cwd,
      execCode: true,
    });
    const [first, second] = readFileSync(join(cwd, 'told'), 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    expect(second.invocation).toEqual(first.invocation);
    expect(second.attempt.id).not.toBe(first.attempt.id);
  });

  test('exec-code writes land in an ephemeral ARCHON_HOME temp dir, not the repo', async () => {
    const home = temporaryDirectory();
    const cwd = temporaryDirectory();
    const previousHome = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = home;
    try {
      const workflow = makeTestWorkflow({
        name: 'hermetic',
        nodes: [
          {
            id: 'code',
            bash: 'printf data > "$ARTIFACTS_DIR/out.txt"\nprintf s > "$STATE_DIR/s.txt"\ncat "$ARTIFACTS_DIR/out.txt"\necho\necho "$ARTIFACTS_DIR"',
          },
        ],
      });
      const result = await dryRunWorkflow({ workflow, cwd, execCode: true });

      expect(result.outcome).toBe('completed');
      const [written, reportedDir] = (result.trace[0]?.output ?? '').split('\n');
      expect(written).toBe('data');
      expect(reportedDir?.startsWith(join(home, 'temp'))).toBe(true);
      expect(existsSync(join(cwd, '.archon'))).toBe(false);
      expect(readdirSync(join(home, 'temp'))).toEqual([]);
    } finally {
      if (previousHome === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = previousHome;
    }
  });

  test('exec-code delivers generated bindings and lists them in the filter manifest', async () => {
    const key = inputEnvKey('project-setting');
    const result = await dryRunWorkflow({
      workflow: makeTestWorkflow({
        name: 'binding-env',
        nodes: [
          {
            id: 'code',
            runtime: 'bun',
            script: `console.log(JSON.stringify({ value: process.env.${key}, keys: JSON.parse(process.env.ARCHON_RUN_ENV_KEYS) }));`,
            with: { 'project-setting': 'bound value' },
          },
        ],
      }),
      execCode: true,
    });

    expect(result.outcome).toBe('completed');
    expect(JSON.parse(result.trace[0]?.output ?? 'null')).toEqual({
      value: 'bound value',
      keys: [...runEnvKeys, key],
    });
  });

  test('a typed-outputs binding reads the outputs stubbed producers gave the simulation', async () => {
    const verdict = {
      output_type: 'verdict',
      output_format: {
        type: 'object',
        properties: { ready: { type: 'boolean' } },
        required: ['ready'],
      },
    };
    const workflow = makeTestWorkflow({
      name: 'typed-outputs-dry-run',
      nodes: [
        { id: 'first', prompt: 'judge', ...verdict },
        {
          id: 'rounds',
          depends_on: ['first'],
          loop: {
            until_bash: 'true',
            max_iterations: 2,
            nodes: [{ id: 'judge', prompt: 'judge again', ...verdict }],
          },
        },
        {
          id: 'read',
          runtime: 'bun',
          script: 'console.log(process.env.INPUTS_VERDICTS)',
          depends_on: ['rounds'],
          with: { verdicts: { outputs: 'verdict' } },
        },
      ],
    });

    const result = await dryRunWorkflow({
      workflow,
      stubs: { first: { ready: false }, judge: { ready: true } },
      execCode: true,
    });

    expect(result.outcome).toBe('completed');
    const records = JSON.parse(result.summary ?? 'null') as { at: string }[];
    expect(records.map(({ at: _at, ...record }) => record)).toEqual([
      { node: 'first', loop: [], value: { ready: false } },
      { node: 'judge', loop: [{ group: 'rounds', iteration: 1 }], value: { ready: true } },
    ]);
  });

  test('a typed-outputs binding fails a simulated node on a stub that is not a JSON document', async () => {
    const result = await dryRunWorkflow({
      workflow: makeTestWorkflow({
        name: 'typed-outputs-prose',
        nodes: [
          { id: 'prose', prompt: 'write', output_type: 'verdict' },
          {
            id: 'read',
            runtime: 'bun',
            script: 'read-verdicts',
            depends_on: ['prose'],
            with: { verdicts: { outputs: 'verdict' } },
          },
        ],
      }),
      stubs: { prose: 'looks fine', read: 'unused' },
    });

    expect(result.outcome).toBe('failed');
    expect(result.trace.at(-1)?.reason).toContain("declare output_format on 'prose'");
  });

  test('exec-code receives the fixed engine-owned environment', async () => {
    const workflow = makeTestWorkflow({
      name: 'engine-env',
      nodes: [
        {
          id: 'code',
          bash: `printf '%s|%s|%s|%s|%s|%s' "$WORKFLOW_ID" "$BASE_BRANCH" "$ARGUMENTS" "$LOG_DIR" "$LOOP_PREV_OUTPUT" "$ARCHON_RUN_ENV_KEYS"`,
        },
      ],
    });
    const result = await dryRunWorkflow({
      workflow,
      userMessage: 'hello',
      execCode: true,
    });

    expect(result.outcome).toBe('completed');
    const fields = result.trace[0]?.output?.split('|') ?? [];
    expect(fields.slice(0, 3)).toEqual(['dry-run', 'dry-run-base', 'hello']);
    expect(fields[3]).toContain(`${sep}dry-run-`);
    expect(fields[3]).toEndWith(`${sep}logs`);
    expect(fields[4]).toBe('');
    expect(JSON.parse(fields[5] ?? 'null')).toEqual(runEnvKeys);
  });

  test("exec-code keeps the operator's home whatever the project's env names", async () => {
    const result = await dryRunWorkflow({
      workflow: makeTestWorkflow({
        name: 'project-home',
        nodes: [
          {
            id: 'code',
            bash: `printf '%s|%s|%s' "$ARCHON_HOME" "$ARCHON_DOCKER" "$WORKSPACE_PATH"`,
          },
        ],
      }),
      config: {
        assistant: undefined,
        assistants: { claude: {}, codex: {} },
        commands: {},
        envVars: {
          ARCHON_HOME: '/project/home',
          ARCHON_DOCKER: 'true',
          WORKSPACE_PATH: '/workspace',
        },
      },
      execCode: true,
    });
    expect(result.trace[0]?.output).toBe(`${process.env.ARCHON_HOME}|false|/workspace`);
  });

  test('a dry run that executes nothing creates no temp directory', async () => {
    const home = temporaryDirectory();
    const previousHome = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = home;
    try {
      const workflow = makeTestWorkflow({
        name: 'stub-only',
        nodes: [{ id: 'code', bash: 'printf never-runs' }],
      });
      const result = await dryRunWorkflow({
        workflow,
        stubs: { code: 'stubbed' },
        execCode: true,
      });

      expect(result.outcome).toBe('completed');
      expect(existsSync(join(home, 'temp'))).toBe(false);
    } finally {
      if (previousHome === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = previousHome;
    }
  });
});
