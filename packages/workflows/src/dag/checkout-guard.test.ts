// @archon-test-isolated
import { describe, mock, beforeEach, afterEach, it, expect, spyOn } from 'bun:test';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { mkdir, writeFile, readFile, rm, symlink, readdir } from 'fs/promises';
import { existsSync } from 'fs';
import * as fsPromises from 'node:fs/promises';
import {
  assertCheckoutUntouched,
  checkoutSnapshotExcludes,
  recordCheckoutViolation,
  snapshotCheckout,
  snapshotGuardedNode,
} from './checkout-guard';
import { finishNodeExecution, newNodeInvocation, startNodeExecution } from '../node-execution';
import { serializeNodeOutput } from '../node-record-serialization';
import * as git from '@archon/git';
import { removeTempTree } from '@archon/paths/test-utils';
import { dagNodeSchema, type ExecNode, type DagNode } from '../schemas';
import { executeDagWorkflow } from '../dag-executor';
import type { PersistedNodeOutput } from '../store';
import {
  createMockDeps,
  createMockPlatform,
  makeWorkflowRun,
  dagOptions,
  mockSendQueryDag,
  mockGetAgentProviderDag,
  mockClaudeCapabilities,
  mockLogFn,
  readTranscript,
} from './test-utils';

// ---------------------------------------------------------------------------
// mutates_checkout: false — per-node tree-integrity assertion (#2771)
// ---------------------------------------------------------------------------

describe('executeDagWorkflow -- node-level mutates_checkout: false (#2771)', () => {
  let testDir: string;

  // Three git processes, not five: the identity travels as `-c` overrides on the commit
  // rather than as two separate `git config` writes. These tests pay this cost, and
  // process creation is the expensive part on Windows CI (#2882).
  const initRepo = async (dir: string): Promise<void> => {
    await git.execFileAsync('git', ['init', '-q'], { cwd: dir });
    await git.execFileAsync('git', ['add', '-A'], { cwd: dir });
    await git.execFileAsync(
      'git',
      ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init', '--allow-empty'],
      { cwd: dir }
    );
  };

  const gitOut = async (...args: string[]): Promise<string> =>
    (await git.execFileAsync('git', args, { cwd: testDir })).stdout.trim();

  const runBashNode = async (
    script: string,
    declareReadOnly: boolean,
    retry?: ExecNode['retry']
  ): Promise<ReturnType<typeof createMockDeps>> => {
    const mockDeps = createMockDeps();
    const platform = createMockPlatform();
    const workflowRun = makeWorkflowRun('mc-run-id', {
      workflow_name: 'mc-test',
      conversation_id: 'conv-mc',
      user_message: 'mc test',
    });
    const bashNode: ExecNode = {
      id: 'guarded',
      kind: 'exec',
      runtime: 'sh',
      script,
      retry,
      ...(declareReadOnly ? { mutates_checkout: false as const } : {}),
    };
    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        platform,
        conversationId: 'conv-mc',
        cwd: testDir,
        workflow: { name: 'mc-test', nodes: [bashNode] },
        workflowRun,
      })
    );
    return mockDeps;
  };

  const nodeFailedError = (
    deps: ReturnType<typeof createMockDeps>,
    nodeId: string
  ): string | undefined => {
    const calls = (deps.store.createWorkflowEvent as ReturnType<typeof mock>).mock.calls as Array<
      [{ event_type: string; step_name?: string; data?: { error?: string } }]
    >;
    const failed = calls.find(([e]) => e.event_type === 'node_failed' && e.step_name === nodeId);
    return failed?.[0].data?.error;
  };

  /** The whole error of node `guarded` when no guarded sibling ran beside it. */
  const violation = (what: string): string =>
    `The checkout changed while node \`guarded\` ran: ${what}. The node declared \`mutates_checkout: false\`. Archon cannot see whether the node, an operator or another run changed it.`;

  beforeEach(async () => {
    testDir = join(tmpdir(), `dag-mc-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(testDir, { recursive: true });

    mockSendQueryDag.mockClear();
    mockGetAgentProviderDag.mockClear();
    mockLogFn.mockClear();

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

  it('a clean read-only node succeeds', async () => {
    await initRepo(testDir);
    const deps = await runBashNode('echo untouched', true);
    expect(nodeFailedError(deps, 'guarded')).toBeUndefined();
  });

  it('a read-only node that writes to the tree fails naming the node and path', async () => {
    await initRepo(testDir);
    const deps = await runBashNode('touch stray.txt', true);
    const error = nodeFailedError(deps, 'guarded');
    expect(error).toBeDefined();
    expect(error).toContain('guarded');
    expect(error).toContain('mutates_checkout: false');
    expect(error).toContain('stray.txt');
  });

  it('a file that something else wrote fails the node without blaming it', async () => {
    await initRepo(testDir);
    // The node writes nothing in the checkout. This process writes the file, once the node
    // has started, and the node ends only after it is there.
    const node = runBashNode(
      'mkdir -p "$ARTIFACTS_DIR" && touch "$ARTIFACTS_DIR/started" && i=0; ' +
        'while [ ! -f stray.txt ]; do i=$((i+1)); [ $i -gt 40 ] && exit 1; sleep 0.1; done',
      true
    );
    const started = join(testDir, 'artifacts', 'started');
    for (let i = 0; i < 100 && !existsSync(started); i++) await Bun.sleep(50);
    expect(existsSync(started)).toBe(true);
    await writeFile(join(testDir, 'stray.txt'), '');
    const deps = await node;
    expect(nodeFailedError(deps, 'guarded')).toBe(violation('`stray.txt`'));
    const events = (deps.store.createWorkflowEvent as ReturnType<typeof mock>).mock.calls as Array<
      [{ event_type: string; step_name?: string }]
    >;
    expect(
      events.filter(([e]) => e.event_type === 'node_failed' && e.step_name === 'guarded')
    ).toHaveLength(1);
  });

  describe('HEAD moving fails the node even with a clean tree (#7381)', () => {
    const commit = 'git -c user.email=t@t -c user.name=t commit -q';
    const expectRunFailed = (deps: ReturnType<typeof createMockDeps>): void => {
      expect(deps.store.failWorkflowRun).toHaveBeenCalled();
      expect(deps.store.completeWorkflowRun).not.toHaveBeenCalled();
    };

    it('an empty commit fails and names both commits', async () => {
      await initRepo(testDir);
      const before = await gitOut('rev-parse', 'HEAD');
      const deps = await runBashNode(`${commit} --allow-empty -m x`, true);
      const after = await gitOut('rev-parse', 'HEAD');
      const error = nodeFailedError(deps, 'guarded');
      expect(error).toContain('HEAD moved from');
      expect(error).toContain(before);
      expect(error).toContain(after);
      expect(error).not.toContain('; ');
      expectRunFailed(deps);
    });

    it('committing a new file fails', async () => {
      await initRepo(testDir);
      const deps = await runBashNode(`echo c > c.txt && git add c.txt && ${commit} -m c`, true);
      expect(nodeFailedError(deps, 'guarded')).toContain('HEAD moved from');
      expectRunFailed(deps);
    });

    it('switching branch at the same commit fails and names both branches', async () => {
      await initRepo(testDir);
      const initial = await gitOut('symbolic-ref', '--short', 'HEAD');
      const head = await gitOut('rev-parse', 'HEAD');
      const deps = await runBashNode('git switch -q -c other', true);
      expect(nodeFailedError(deps, 'guarded')).toBe(
        violation(`HEAD moved from ${initial} at ${head} to other at ${head}`)
      );
      expectRunFailed(deps);
    });

    it('paths and HEAD come from the checkout at cwd, not an inherited GIT_DIR', async () => {
      await initRepo(testDir);
      const other = join(testDir, 'other');
      await mkdir(other);
      await git.execFileAsync('git', ['init', '-q', '-b', 'elsewhere'], { cwd: other });
      await writeFile(join(other, 'b-only'), '');
      const inherited = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
      process.env.GIT_DIR = join(other, '.git');
      process.env.GIT_WORK_TREE = other;
      try {
        const before = await snapshotGuardedNode(
          { cwd: testDir, guardedScratchCleanup: true },
          { id: 'reader', kind: 'exec', runtime: 'sh', script: 'true', mutates_checkout: false },
          []
        );
        expect(before?.head?.branch).not.toBe('refs/heads/elsewhere');
        expect([...(before?.paths?.keys() ?? [])]).toEqual(['other/']);
      } finally {
        for (const [key, value] of Object.entries(inherited)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });

    it('a commit still fails when the status is too large to read', async () => {
      await initRepo(testDir);
      const execFile = git.execFileAsync;
      const exec = spyOn(git, 'execFileAsync').mockImplementation(async (cmd, args, options) => {
        if (cmd === 'git' && args[0] === 'status') {
          throw new git.GitFailure('unclassified', 'stdout maxBuffer length exceeded');
        }
        return execFile(cmd, args, options);
      });
      try {
        const deps = await runBashNode(`${commit} --allow-empty -m x`, true);
        expect(nodeFailedError(deps, 'guarded')).toContain('HEAD moved from');
        expectRunFailed(deps);
      } finally {
        exec.mockRestore();
      }
    });

    it('detaching HEAD fails', async () => {
      await initRepo(testDir);
      const deps = await runBashNode('git checkout -q --detach', true);
      expect(nodeFailedError(deps, 'guarded')).toContain('to detached HEAD at');
    });

    it('the first commit in an empty repository fails', async () => {
      await git.execFileAsync('git', ['init', '-q'], { cwd: testDir });
      const deps = await runBashNode(`${commit} --allow-empty -m first`, true);
      expect(nodeFailedError(deps, 'guarded')).toContain('at no commit to');
    });
  });

  it('detects a same-size edit to an already-dirty tracked file', async () => {
    await writeFile(join(testDir, 'tracked.txt'), 'clean');
    await initRepo(testDir);
    await writeFile(join(testDir, 'tracked.txt'), 'dirty');
    const deps = await runBashNode('printf other > tracked.txt', true);
    expect(nodeFailedError(deps, 'guarded')).toContain('mutates_checkout: false');
    expect(nodeFailedError(deps, 'guarded')).toContain('tracked.txt');
  });

  it('detects a new file inside an already-untracked directory', async () => {
    await initRepo(testDir);
    await mkdir(join(testDir, 'untracked'));
    await writeFile(join(testDir, 'untracked', 'before.txt'), 'before');
    const deps = await runBashNode('touch untracked/after.txt', true);
    expect(nodeFailedError(deps, 'guarded')).toContain('mutates_checkout: false');
    expect(nodeFailedError(deps, 'guarded')).toContain('untracked/after.txt');
  });

  it('detects a guarded agent editing an already-dirty tracked file', async () => {
    await writeFile(join(testDir, 'tracked.txt'), 'clean');
    await initRepo(testDir);
    await writeFile(join(testDir, 'tracked.txt'), 'dirty');
    mockSendQueryDag.mockImplementation(async function* () {
      await writeFile(join(testDir, 'tracked.txt'), 'other');
      yield { type: 'agent_message_chunk', text: 'Review complete.' };
      yield { type: 'result', sessionId: 'dag-session-id' };
    });
    const deps = createMockDeps();
    await executeDagWorkflow(
      dagOptions({
        deps,
        platform: createMockPlatform(),
        conversationId: 'conv-mc',
        workflowRun: makeWorkflowRun('mc-run-id'),
        cwd: testDir,
        workflow: {
          name: 'guarded-agent',
          nodes: [
            {
              id: 'guarded',
              kind: 'agent',
              source: { kind: 'inline', prompt: 'Review the checkout.' },
              mutates_checkout: false,
            },
          ],
        },
      })
    );
    expect(mockSendQueryDag).toHaveBeenCalledTimes(1);
    expect(nodeFailedError(deps, 'guarded')).toContain('mutates_checkout: false');
    expect(nodeFailedError(deps, 'guarded')).toContain('tracked.txt');
  });

  it('accepts an unchanged dirty checkout', async () => {
    await writeFile(join(testDir, 'tracked.txt'), 'clean');
    await initRepo(testDir);
    await writeFile(join(testDir, 'tracked.txt'), 'dirty');
    expect(nodeFailedError(await runBashNode('echo untouched', true), 'guarded')).toBeUndefined();
  });

  it('names a dirty path removed from status', async () => {
    await initRepo(testDir);
    await writeFile(join(testDir, 'removed.txt'), 'dirty');
    expect(nodeFailedError(await runBashNode('rm removed.txt', true), 'guarded')).toContain(
      'removed.txt'
    );
  });

  it('does not retry a checkout violation', async () => {
    await initRepo(testDir);
    const deps = await runBashNode(
      'mkdir -p "$ARTIFACTS_DIR" && echo attempt >> "$ARTIFACTS_DIR/attempts" && touch stray.txt',
      true,
      { max_attempts: 3, delay_ms: 1, on_error: 'all' }
    );
    expect(await readFile(join(testDir, 'artifacts', 'attempts'), 'utf8')).toBe('attempt\n');
    expect(deps.store.createWorkflowEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event_type: 'node_failed',
        data: expect.objectContaining({ failure_kind: 'output_contract' }),
      })
    );
  });

  it('fingerprints edits to an already-untracked file', async () => {
    await initRepo(testDir);
    const path = join(testDir, 'untracked.txt');
    await writeFile(path, 'before');
    const before = await snapshotCheckout(testDir, []);
    await writeFile(path, 'after!');
    const after = await snapshotCheckout(testDir, []);
    expect(before).toBeDefined();
    expect(after).toBeDefined();
    expect(after?.get('untracked.txt')).not.toEqual(before?.get('untracked.txt'));
  });

  it.each(['artifacts', 'state', 'logs'])(
    'excludes %s in a mixed untracked parent from a nested cwd',
    async root => {
      await initRepo(testDir);
      const parent = join(testDir, 'untracked');
      const engineRoot = join(parent, root);
      await mkdir(engineRoot, { recursive: true });
      await writeFile(join(engineRoot, 'output'), 'before');
      await writeFile(join(parent, 'user.txt'), 'before');
      const excludes = checkoutSnapshotExcludes(
        join(parent, 'artifacts'),
        join(parent, 'state'),
        join(parent, 'logs')
      );
      const before = await snapshotCheckout(parent, excludes);
      expect([...(before?.keys() ?? [])]).toEqual(['untracked/user.txt']);
      await writeFile(join(engineRoot, 'output'), 'after');
      expect(await snapshotCheckout(parent, excludes)).toEqual(before);
      await writeFile(join(parent, 'user.txt'), 'after');
      expect(await snapshotCheckout(parent, excludes)).not.toEqual(before);
    }
  );

  it('preserves literal filenames and consumes NUL rename source records', async () => {
    const source = 'old - 日本語.txt';
    const destination = 'new - 日本語.txt';
    await writeFile(join(testDir, source), 'content');
    await initRepo(testDir);
    await git.execFileAsync('git', ['mv', source, destination], { cwd: testDir });
    await writeFile(join(testDir, destination), 'dirty!!');
    const names =
      process.platform === 'win32'
        ? ['unicode-å.txt']
        : ['arrow ->.txt', 'tab\t.txt', 'line\n.txt'];
    for (const name of names) await writeFile(join(testDir, name), name);
    const before = await snapshotCheckout(testDir, []);
    expect(before).toBeDefined();
    expect([...(before?.keys() ?? [])].sort()).toEqual([source, destination, ...names].sort());
    expect(before?.get(source)?.content.kind).toBe('missing');
    await writeFile(join(testDir, destination), 'changed');
    const after = await snapshotCheckout(testDir, []);
    expect(after?.get(destination)).not.toEqual(before?.get(destination));
    expect(after?.get(source)).toEqual(before?.get(source));
  });

  it('resolves dirty tracked files from a nested cwd', async () => {
    await writeFile(join(testDir, 'tracked.txt'), 'clean');
    await mkdir(join(testDir, 'nested'));
    await initRepo(testDir);
    await writeFile(join(testDir, 'tracked.txt'), 'dirty');
    const before = await snapshotCheckout(join(testDir, 'nested'), []);
    expect(before).toEqual(await snapshotCheckout(testDir, []));
    expect(before?.get('tracked.txt')?.content.kind).toBe('file');
    await writeFile(join(testDir, 'tracked.txt'), 'other');
    expect(await snapshotCheckout(join(testDir, 'nested'), [])).not.toEqual(before);
  });

  it('keeps the visible endpoint of a rename into an excluded directory', async () => {
    await writeFile(join(testDir, 'visible.txt'), 'content');
    await initRepo(testDir);
    const excluded = join(testDir, 'engine');
    await mkdir(excluded);
    await git.execFileAsync('git', ['mv', 'visible.txt', 'engine/moved.txt'], { cwd: testDir });
    expect([...((await snapshotCheckout(testDir, [excluded]))?.keys() ?? [])]).toEqual([
      'visible.txt',
    ]);
  });

  it.skipIf(process.platform === 'win32')(
    'fingerprints dangling symlinks without following them',
    async () => {
      await initRepo(testDir);
      const link = join(testDir, 'link');
      await symlink('missing-one', link);
      const before = await snapshotCheckout(testDir, []);
      expect(before?.get('link')?.content).toEqual({ kind: 'symlink', value: 'missing-one' });
      await rm(link);
      await symlink('missing-two', link);
      expect(await snapshotCheckout(testDir, [])).not.toEqual(before);
    }
  );

  it('returns unavailable on Git failure', async () => {
    const error = new git.GitFailure('unclassified', 'failed');
    const exec = spyOn(git, 'execFileAsync').mockRejectedValue(error);
    try {
      expect(await snapshotCheckout(testDir, [])).toBeUndefined();
      expect(mockLogFn).toHaveBeenCalledWith(
        { cwd: testDir, err: error },
        'dag_checkout_snapshot_unavailable'
      );
    } finally {
      exec.mockRestore();
    }
  });

  it.each(['before', 'after'])(
    'skips the path comparison when the %s status exceeds the subprocess output buffer',
    async phase => {
      await initRepo(testDir);
      const execFile = git.execFileAsync;
      let statusCalls = 0;
      const exec = spyOn(git, 'execFileAsync').mockImplementation(async (cmd, args, options) => {
        if (cmd === 'git' && args[0] === 'status') {
          statusCalls++;
          if (statusCalls === (phase === 'before' ? 1 : 2)) {
            expect(options?.maxBuffer).toBeUndefined();
            const cause = Object.assign(new Error('stdout maxBuffer length exceeded'), {
              code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
            });
            throw new git.GitFailure('unclassified', cause.message, cause);
          }
        }
        return execFile(cmd, args, options);
      });
      try {
        const deps = await runBashNode('touch stray.txt', true);
        // HEAD was still read on both sides, so the status is read after the node either way.
        expect(statusCalls).toBe(2);
        expect(await readFile(join(testDir, 'stray.txt'), 'utf8')).toBe('');
        expect(nodeFailedError(deps, 'guarded')).toBeUndefined();
        expect(deps.store.createWorkflowEvent).toHaveBeenCalledWith(
          expect.objectContaining({ event_type: 'node_completed', step_name: 'guarded' })
        );
        expect(deps.store.completeWorkflowRun).toHaveBeenCalled();
        expect(mockLogFn).toHaveBeenCalledWith(
          {
            cwd: testDir,
            err: expect.objectContaining({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }),
          },
          'dag_checkout_snapshot_unavailable'
        );
      } finally {
        exec.mockRestore();
      }
    }
  );

  it('the Git subprocess boundary rejects output above its default 1 MiB limit', async () => {
    const config = join(testDir, 'buffer-test.config');
    const args = ['config', '--file', config, '--get', 'buffer.value'];
    await writeFile(config, `[buffer]\nvalue = ${'x'.repeat(1024 * 1024 - 2)}\n`);
    expect((await git.execFileAsync('git', args)).stdout.length).toBe(1024 * 1024 - 1);
    await writeFile(config, `[buffer]\nvalue = ${'x'.repeat(1024 * 1024)}\n`);
    await expect(git.execFileAsync('git', args)).rejects.toMatchObject({
      code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
    });
  });

  it('discards a partial snapshot on filesystem failure', async () => {
    await initRepo(testDir);
    await writeFile(join(testDir, 'first'), 'one');
    await writeFile(join(testDir, 'second'), 'two');
    const stat = spyOn(fsPromises, 'lstat');
    stat.mockResolvedValueOnce(await fsPromises.stat(join(testDir, 'first')));
    const error = Object.assign(new Error('denied'), { code: 'EACCES' });
    stat.mockRejectedValueOnce(error);
    try {
      expect(await snapshotCheckout(testDir, [])).toBeUndefined();
      expect(stat).toHaveBeenCalledTimes(2);
      expect(mockLogFn).toHaveBeenCalledWith(
        { cwd: testDir, err: error },
        'dag_checkout_snapshot_unavailable'
      );
    } finally {
      stat.mockRestore();
    }
  });

  it('an undeclared mutating node is not checked', async () => {
    await initRepo(testDir);
    const deps = await runBashNode('touch stray.txt', false);
    expect(nodeFailedError(deps, 'guarded')).toBeUndefined();
  });

  it('writes under the engine-owned artifacts dir do not trip the assertion', async () => {
    await initRepo(testDir);
    // executeBashNode injects ARTIFACTS_DIR into the script's environment.
    const deps = await runBashNode(
      'mkdir -p "$ARTIFACTS_DIR" && echo x > "$ARTIFACTS_DIR/out.txt"',
      true
    );
    expect(nodeFailedError(deps, 'guarded')).toBeUndefined();
  });

  it('a write to a sibling that only shares the artifacts dir name prefix still trips it', async () => {
    await initRepo(testDir);
    const deps = await runBashNode(
      'mkdir -p "${ARTIFACTS_DIR}-old" && echo x > "${ARTIFACTS_DIR}-old/out.txt"',
      true
    );
    const error = nodeFailedError(deps, 'guarded');
    expect(error).toContain('mutates_checkout: false');
    expect(error).toContain('artifacts-old');
  });

  it('outside a git repo the check fails open and the node succeeds', async () => {
    const deps = await runBashNode('touch stray.txt', true);
    expect(nodeFailedError(deps, 'guarded')).toBeUndefined();
  });

  it('a mutating sibling in the same layer is not attributed to a guarded node', async () => {
    await initRepo(testDir);
    const mockDeps = createMockDeps();
    const platform = createMockPlatform();
    const workflowRun = makeWorkflowRun('mc-run-id', {
      workflow_name: 'mc-test',
      conversation_id: 'conv-mc',
      user_message: 'mc test',
    });
    const nodes: ExecNode[] = [
      {
        id: 'guarded',
        kind: 'exec',
        runtime: 'sh',
        script: 'echo read-only',
        mutates_checkout: false as const,
      },
      { id: 'mutator', kind: 'exec', runtime: 'sh', script: 'touch sibling.txt' },
    ];
    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        platform,
        conversationId: 'conv-mc',
        cwd: testDir,
        workflow: { name: 'mc-test', nodes },
        workflowRun,
      })
    );
    expect(nodeFailedError(mockDeps, 'guarded')).toBeUndefined();
  });

  const runGuardedLayer = async (
    scripts: Record<string, string>,
    priorCompletedNodes?: Map<string, PersistedNodeOutput>
  ): Promise<ReturnType<typeof createMockDeps>> => {
    const mockDeps = createMockDeps();
    const workflowRun = makeWorkflowRun('mc-run-id', {
      workflow_name: 'mc-test',
      conversation_id: 'conv-mc',
      user_message: 'mc test',
    });
    const nodes: ExecNode[] = Object.entries(scripts).map(([id, script]) => ({
      id,
      kind: 'exec',
      runtime: 'sh',
      script,
      mutates_checkout: false as const,
    }));
    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        platform: createMockPlatform(),
        conversationId: 'conv-mc',
        cwd: testDir,
        workflow: { name: 'mc-test', nodes },
        workflowRun,
        priorCompletedNodes,
      })
    );
    return mockDeps;
  };

  it('a layer of guarded nodes only runs its nodes concurrently', async () => {
    await initRepo(testDir);
    // Each node marks itself started, then waits for the other's mark. Run one after
    // the other, the first never sees the second's mark and fails at the bound.
    const meetThenExit = (self: string, other: string): string =>
      `mkdir -p "$ARTIFACTS_DIR" && touch "$ARTIFACTS_DIR/${self}" && i=0; ` +
      `while [ ! -f "$ARTIFACTS_DIR/${other}" ]; do i=$((i+1)); ` +
      `[ $i -gt 40 ] && exit 1; sleep 0.1; done`;
    const deps = await runGuardedLayer({
      first: meetThenExit('first', 'second'),
      second: meetThenExit('second', 'first'),
    });
    expect(nodeFailedError(deps, 'first')).toBeUndefined();
    expect(nodeFailedError(deps, 'second')).toBeUndefined();
  });

  it('a write in a concurrent guarded layer fails every guarded node whose window it landed in', async () => {
    await initRepo(testDir);
    // The writer writes only after the reader has started, and the reader exits only
    // after the write, so the write lands inside both nodes' windows.
    const deps = await runGuardedLayer({
      writer:
        'i=0; while [ ! -f "$ARTIFACTS_DIR/reader" ]; do i=$((i+1)); ' +
        '[ $i -gt 40 ] && exit 1; sleep 0.1; done; touch stray.txt',
      reader:
        'mkdir -p "$ARTIFACTS_DIR" && touch "$ARTIFACTS_DIR/reader" && i=0; ' +
        'while [ ! -f stray.txt ]; do i=$((i+1)); [ $i -gt 40 ] && exit 1; sleep 0.1; done',
    });
    const writerError = nodeFailedError(deps, 'writer');
    expect(writerError).toBe(
      'The checkout changed while node `writer` ran: `stray.txt`. The node declared `mutates_checkout: false`. Archon cannot see whether the node, a guarded sibling in its parallel layer (`reader`), an operator or another run changed it.'
    );
    // The innocent reader fails too: one repo-wide snapshot cannot tell whose write it saw.
    const readerError = nodeFailedError(deps, 'reader');
    expect(readerError).toContain('stray.txt');
    expect(readerError).toContain('parallel layer (`writer`)');
  });

  it('a loop declaring mutates_checkout: false still serializes its layer', async () => {
    await initRepo(testDir);
    const mockDeps = createMockDeps();
    // The guarded node waits briefly for the loop's write. Run concurrently, the write
    // lands inside its window and fails it; run one after the other, it never sees it.
    const nodes: DagNode[] = [
      {
        id: 'guarded',
        kind: 'exec',
        runtime: 'sh',
        script:
          'i=0; while [ ! -f loop.txt ]; do i=$((i+1)); [ $i -gt 10 ] && exit 0; sleep 0.1; done',
        mutates_checkout: false,
      },
      {
        id: 'looper',
        kind: 'loop_group',
        mutates_checkout: false,
        loop_group: {
          fresh_context: false,
          until_bash: 'touch loop.txt',
          max_iterations: 1,
          nodes: [{ id: 'step', kind: 'agent', source: { kind: 'inline', prompt: 'Do a task.' } }],
        },
      },
    ];
    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        platform: createMockPlatform(),
        conversationId: 'conv-mc',
        cwd: testDir,
        workflow: { name: 'mc-test', nodes },
        workflowRun: makeWorkflowRun('mc-run-id', {
          workflow_name: 'mc-test',
          conversation_id: 'conv-mc',
          user_message: 'mc test',
        }),
      })
    );
    expect(nodeFailedError(mockDeps, 'guarded')).toBeUndefined();
    expect(nodeFailedError(mockDeps, 'looper')).toBeUndefined();
  });

  it('a violation names no guarded node from an earlier layer', async () => {
    await initRepo(testDir);
    const mockDeps = createMockDeps();
    const guarded = (id: string, script: string, depends_on?: string[]): ExecNode => ({
      id,
      kind: 'exec',
      runtime: 'sh',
      script,
      mutates_checkout: false as const,
      ...(depends_on ? { depends_on } : {}),
    });
    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        platform: createMockPlatform(),
        conversationId: 'conv-mc',
        cwd: testDir,
        workflow: {
          name: 'mc-test',
          nodes: [
            guarded('first', 'echo a'),
            guarded('second', 'echo b'),
            guarded('writer', 'touch stray.txt', ['first', 'second']),
          ],
        },
        workflowRun: makeWorkflowRun('mc-run-id', {
          workflow_name: 'mc-test',
          conversation_id: 'conv-mc',
          user_message: 'mc test',
        }),
      })
    );
    const error = nodeFailedError(mockDeps, 'writer');
    expect(error).toContain('stray.txt');
    expect(error).not.toContain('first');
    expect(error).not.toContain('second');
  });

  it('a violation on resume names no sibling reused from the prior run', async () => {
    await initRepo(testDir);
    const deps = await runGuardedLayer(
      { writer: 'touch stray.txt', cachedA: 'echo a', cachedB: 'echo b' },
      new Map([
        ['cachedA', { output: 'a' }],
        ['cachedB', { output: 'b' }],
      ])
    );
    const error = nodeFailedError(deps, 'writer');
    expect(error).toContain('stray.txt');
    expect(error).not.toContain('cachedA');
    expect(error).not.toContain('cachedB');
  });

  it('non-ASCII paths under excluded dirs do not trip the assertion', async () => {
    await initRepo(testDir);
    const deps = await runBashNode(
      'mkdir -p "$ARTIFACTS_DIR/日本語" && echo x > "$ARTIFACTS_DIR/日本語/out.txt"',
      true
    );
    expect(nodeFailedError(deps, 'guarded')).toBeUndefined();
  });

  describe('scratch cleanup when the run holds its worktree alone (#6750)', () => {
    const run = async (
      nodes: Parameters<typeof dagOptions>[0]['workflow']['nodes']
    ): Promise<ReturnType<typeof createMockDeps>> => {
      const deps = createMockDeps();
      await executeDagWorkflow({
        ...dagOptions({
          deps,
          platform: createMockPlatform(),
          conversationId: 'conv-mc',
          cwd: testDir,
          workflow: { name: 'mc-test', nodes },
          workflowRun: makeWorkflowRun('mc-run-id'),
        }),
        guardedScratchCleanup: true,
      });
      return deps;
    };
    const guarded = (script: string, id = 'guarded'): ExecNode => ({
      id,
      kind: 'exec',
      runtime: 'sh',
      script,
      mutates_checkout: false,
    });
    const warnings = (
      deps: ReturnType<typeof createMockDeps>
    ): Array<{ workflow_run_id: string; step_name?: string; data?: { warnings?: string[] } }> =>
      (
        (deps.store.createWorkflowEvent as ReturnType<typeof mock>).mock.calls as Array<
          [
            {
              workflow_run_id: string;
              event_type: string;
              step_name?: string;
              data?: { warnings?: string[] };
            },
          ]
        >
      )
        .map(([event]) => event)
        .filter(event => event.event_type === 'workflow_cleanup_warning');
    const notices = async (): Promise<string[]> =>
      (await readTranscript(join(testDir, 'logs'), 'mc-run-id'))
        .filter(row => row.type === 'notice')
        .map(row => String(row.content));
    const scratchCopy = async (step: string, path: string): Promise<string> => {
      const root = join(testDir, 'artifacts', 'checkout-scratch', step);
      const [invocation, ...others] = await readdir(root);
      expect(others).toEqual([]);
      return join(root, invocation, path);
    };
    const failed = (deps: ReturnType<typeof createMockDeps>, suffix: string): string | undefined =>
      (
        (deps.store.createWorkflowEvent as ReturnType<typeof mock>).mock.calls as Array<
          [{ event_type: string; step_name?: string; data?: { error?: string } }]
        >
      ).find(([e]) => e.event_type === 'node_failed' && e.step_name?.endsWith(suffix))?.[0].data
        ?.error;

    it('moves a new untracked file out of the checkout and warns, and the node completes', async () => {
      await initRepo(testDir);
      const deps = await run([guarded('echo scratch > stray.txt && echo prev > prev.json')]);
      expect(nodeFailedError(deps, 'guarded')).toBeUndefined();
      expect(deps.store.completeWorkflowRun).toHaveBeenCalled();
      expect(existsSync(join(testDir, 'stray.txt'))).toBe(false);
      expect(existsSync(join(testDir, 'prev.json'))).toBe(false);
      const copy = await scratchCopy('guarded', 'stray.txt');
      expect(await readFile(copy, 'utf8')).toBe('scratch\n');
      const [warning, ...others] = warnings(deps);
      expect(others).toEqual([]);
      expect(warning?.workflow_run_id).toBe('mc-run-id');
      expect(warning?.step_name).toBe('guarded');
      const text = warning?.data?.warnings?.join('\n') ?? '';
      expect(text).toContain('`stray.txt`');
      expect(text).toContain('`prev.json`');
      expect(text).toContain(copy);
      const [notice, ...otherNotices] = await notices();
      expect(otherNotices).toEqual([]);
      for (const part of ['`guarded`', 'stray.txt', 'prev.json', dirname(copy)]) {
        expect(notice).toContain(part);
      }
    });

    it('a guarded node that leaves nothing behind writes no notice', async () => {
      await initRepo(testDir);
      await run([guarded('echo untouched')]);
      expect(await notices()).toEqual([]);
    });

    it('many moved files give one shortened, single-line notice and a full event', async () => {
      await initRepo(testDir);
      const names = Array.from({ length: 12 }, (_, i) => `f${String(i).padStart(2, '0')}.txt`);
      // Windows allows no newline in a file name.
      if (process.platform !== 'win32') names[0] = 'a\nb.txt';
      const deps = await run([guarded(`touch ${names.map(name => `'${name}'`).join(' ')}`)]);
      expect(warnings(deps)[0]?.data?.warnings).toHaveLength(12);
      const [notice, ...others] = await notices();
      expect(others).toEqual([]);
      expect(notice).toContain('12 ');
      expect(names.filter(name => notice.includes(JSON.stringify(name)))).toEqual(
        names.slice(0, 10)
      );
      expect(notice).toContain('and 2 more');
      expect(notice).not.toContain('\n');
    });

    it('the notice is recorded before the first file is removed', async () => {
      await initRepo(testDir);
      const remove = spyOn(fsPromises, 'unlink').mockRejectedValue(new Error('denied'));
      try {
        const deps = await run([guarded('touch stray.txt')]);
        expect(remove).toHaveBeenCalled();
        expect(nodeFailedError(deps, 'guarded')).toContain('`stray.txt`');
        expect(existsSync(join(testDir, 'stray.txt'))).toBe(true);
        expect(await notices()).toHaveLength(1);
      } finally {
        remove.mockRestore();
      }
    });

    it('never touches scratch for a node that does not declare mutates_checkout: false', async () => {
      await initRepo(testDir);
      const deps = await run([
        { id: 'plain', kind: 'exec', runtime: 'sh', script: 'touch stray.txt' },
      ]);
      expect(nodeFailedError(deps, 'plain')).toBeUndefined();
      expect(existsSync(join(testDir, 'stray.txt'))).toBe(true);
      expect(warnings(deps)).toEqual([]);
    });

    it('a file under an ignored directory that a cleared exclude rule surfaces fails and stays', async () => {
      await initRepo(testDir);
      await writeFile(join(testDir, '.git', 'info', 'exclude'), 'cache/\n');
      await mkdir(join(testDir, 'cache'));
      await writeFile(join(testDir, 'cache', 'old.json'), 'before');
      const deps = await run([guarded('printf "" > .git/info/exclude')]);
      expect(nodeFailedError(deps, 'guarded')).toContain('cache/old.json');
      expect(await readFile(join(testDir, 'cache', 'old.json'), 'utf8')).toBe('before');
      expect(warnings(deps)).toEqual([]);
    });

    it('an ignored file that a cleared exclude rule makes visible fails and stays', async () => {
      await initRepo(testDir);
      await writeFile(join(testDir, '.git', 'info', 'exclude'), 'old.json\n');
      await writeFile(join(testDir, 'old.json'), 'before');
      const deps = await run([guarded('printf "" > .git/info/exclude')]);
      expect(nodeFailedError(deps, 'guarded')).toContain('`old.json`');
      expect(await readFile(join(testDir, 'old.json'), 'utf8')).toBe('before');
      expect(warnings(deps)).toEqual([]);
    });

    it.each([
      ['tracked.txt', 'TRACKED.txt'],
      ['\u00c9.txt', '\u00e9.txt'],
    ])(
      'a case-only rename of tracked %s beside new scratch fails and moves nothing',
      async (from, to) => {
        await writeFile(join(testDir, from), 'clean');
        await initRepo(testDir);
        // A case-insensitive checkout then shows only `?? <new spelling>` and `?? stray.txt`.
        await git.execFileAsync('git', ['config', 'core.ignorecase', 'false'], { cwd: testDir });
        const deps = await run([guarded(`mv '${from}' '${to}' && touch stray.txt`)]);
        expect(nodeFailedError(deps, 'guarded')).toContain('`stray.txt`');
        expect(await readFile(join(testDir, to), 'utf8')).toBe('clean');
        expect(existsSync(join(testDir, 'stray.txt'))).toBe(true);
        expect(warnings(deps)).toEqual([]);
      }
    );

    it('a new name for a tracked file beside new scratch fails and moves nothing', async () => {
      // A hard link makes two names one file on every filesystem: the same shape a
      // folding filesystem gives two spellings of one name.
      await writeFile(join(testDir, 'tracked.txt'), 'clean');
      await initRepo(testDir);
      const deps = await run([guarded('ln tracked.txt alias.txt && touch stray.txt')]);
      expect(nodeFailedError(deps, 'guarded')).toBe(violation('`alias.txt`, `stray.txt`'));
      expect(existsSync(join(testDir, 'alias.txt'))).toBe(true);
      expect(existsSync(join(testDir, 'stray.txt'))).toBe(true);
      expect(warnings(deps)).toEqual([]);
    });

    it("moves a guarded agent node's scratch too", async () => {
      await initRepo(testDir);
      mockSendQueryDag.mockImplementation(async function* () {
        await writeFile(join(testDir, 'prev.json'), '{}');
        yield { type: 'agent_message_chunk', text: 'Verdict: pass.' };
        yield { type: 'result', sessionId: 'dag-session-id' };
      });
      const deps = await run([
        {
          id: 'verdict',
          kind: 'agent',
          source: { kind: 'inline', prompt: 'Give a verdict.' },
          mutates_checkout: false,
        },
      ]);
      expect(nodeFailedError(deps, 'verdict')).toBeUndefined();
      expect(existsSync(join(testDir, 'prev.json'))).toBe(false);
      expect(await readFile(await scratchCopy('verdict', 'prev.json'), 'utf8')).toBe('{}');
    });

    it('a loop body node still fails on a new file: the group may run beside writers', async () => {
      await initRepo(testDir);
      const deps = await run([
        dagNodeSchema.parse({
          id: 'cycle',
          loop: {
            max_iterations: 1,
            until_bash: 'exit 0',
            nodes: [{ id: 'body', bash: 'touch stray.txt', mutates_checkout: false }],
          },
        }),
      ]);
      expect(failed(deps, 'body')).toContain('`stray.txt`');
      expect(existsSync(join(testDir, 'stray.txt'))).toBe(true);
      expect(warnings(deps)).toEqual([]);
    });

    it.each([
      ['an edit to a tracked file', 'echo edited > tracked.txt', '`tracked.txt`', []],
      [
        'a tracked edit beside a new file',
        'echo edited > tracked.txt && touch stray.txt',
        '`stray.txt`, `tracked.txt`',
        ['stray.txt'],
      ],
      ['a deletion of a tracked file', 'rm tracked.txt', '`tracked.txt`', []],
      ['an untracking of a clean file', 'git rm -q --cached tracked.txt', '`tracked.txt`', []],
      [
        'a staged new file',
        'touch staged.txt && git add staged.txt',
        '`staged.txt`',
        ['staged.txt'],
      ],
      [
        'an edit to an untracked file that existed before',
        'echo after > existing.txt',
        '`existing.txt`',
        ['existing.txt'],
      ],
    ])('%s fails exactly as before and moves nothing', async (_, script, named, kept) => {
      await writeFile(join(testDir, 'tracked.txt'), 'clean');
      await initRepo(testDir);
      await writeFile(join(testDir, 'existing.txt'), 'before');
      const deps = await run([guarded(script)]);
      expect(nodeFailedError(deps, 'guarded')).toBe(violation(named));
      for (const path of kept) expect(existsSync(join(testDir, path))).toBe(true);
      expect(warnings(deps)).toEqual([]);
    });

    it('a commit beside a new file keeps the file and fails on the moved HEAD', async () => {
      await initRepo(testDir);
      const branch = await gitOut('symbolic-ref', '--short', 'HEAD');
      const before = await gitOut('rev-parse', 'HEAD');
      const deps = await run([
        guarded(
          'echo c > c.txt && git add c.txt && git -c user.email=t@t -c user.name=t commit -qm c && touch stray.txt'
        ),
      ]);
      const after = await gitOut('rev-parse', 'HEAD');
      expect(nodeFailedError(deps, 'guarded')).toBe(
        violation(`HEAD moved from ${branch} at ${before} to ${branch} at ${after}; \`stray.txt\``)
      );
      expect(existsSync(join(testDir, 'stray.txt'))).toBe(true);
      expect(warnings(deps)).toEqual([]);
    });

    it('a repository with no commit yet keeps the file and fails', async () => {
      await git.execFileAsync('git', ['init', '-q'], { cwd: testDir });
      const deps = await run([guarded('touch stray.txt')]);
      expect(nodeFailedError(deps, 'guarded')).toContain('`stray.txt`');
      expect(existsSync(join(testDir, 'stray.txt'))).toBe(true);
    });

    it('a new ignored file is left alone', async () => {
      await writeFile(join(testDir, '.gitignore'), '*.log\n');
      await initRepo(testDir);
      const deps = await run([guarded('echo x > debug.log')]);
      expect(nodeFailedError(deps, 'guarded')).toBeUndefined();
      expect(existsSync(join(testDir, 'debug.log'))).toBe(true);
      expect(warnings(deps)).toEqual([]);
    });

    it('a file that cannot be copied stays and the node fails', async () => {
      await initRepo(testDir);
      const copy = spyOn(fsPromises, 'cp').mockRejectedValue(new Error('denied'));
      try {
        const deps = await run([guarded('touch stray.txt')]);
        expect(nodeFailedError(deps, 'guarded')).toContain('`stray.txt`');
        expect(existsSync(join(testDir, 'stray.txt'))).toBe(true);
        expect(warnings(deps)).toEqual([]);
        expect(await notices()).toEqual([]);
      } finally {
        copy.mockRestore();
      }
    });

    it('a node whose parallel layer holds another guarded snapshot still fails on a new file', async () => {
      await initRepo(testDir);
      const node = guarded('touch stray.txt', 'writer');
      const deps = createMockDeps();
      // What the scheduler records once a sibling in the same parallel layer has taken its
      // snapshot: the new file may be the sibling's, so it is never moved.
      const ctx = {
        cwd: testDir,
        deps,
        logDir: join(testDir, 'logs'),
        artifactsDir: join(testDir, 'artifacts'),
        guardedLayerSnapshots: new Set(['reader']),
        guardedScratchCleanup: true,
      };
      const before = await snapshotGuardedNode(ctx, node, []);
      await writeFile(join(testDir, 'stray.txt'), '');
      const execution = finishNodeExecution(
        startNodeExecution({
          runId: 'mc-run-id',
          path: node.id,
          node,
          invocation: newNodeInvocation(),
        }),
        { status: 'completed' },
        { output: { text: 'done' } }
      );
      const result = await assertCheckoutUntouched(
        ctx,
        node,
        [],
        before,
        serializeNodeOutput(execution),
        (violation, completed) => recordCheckoutViolation(ctx, node, violation, completed)
      );
      expect(result.state).toBe('failed');
      expect(result.state === 'failed' ? result.error : '').toContain('parallel layer (`reader`)');
      expect(existsSync(join(testDir, 'stray.txt'))).toBe(true);
      expect(warnings(deps)).toEqual([]);
    });

    it('a composed fan-out instance still fails on a new file', async () => {
      await mkdir(join(testDir, '.archon', 'workflows'), { recursive: true });
      await writeFile(
        join(testDir, '.archon', 'workflows', 'scratch-blk.yaml'),
        'name: scratch-blk\ndescription: block\nnodes:\n  - id: guarded\n    bash: touch stray.txt\n    mutates_checkout: false\n'
      );
      await initRepo(testDir);
      const deps = await run([
        {
          id: 'fan',
          kind: 'compose_fan_out',
          include: 'scratch-blk',
          fan_out: { items: '[1]', as: 'item', max_parallel: 1, join: 'all_done' },
        },
      ]);
      expect(failed(deps, 'guarded')).toContain('`stray.txt`');
      expect(existsSync(join(testDir, 'stray.txt'))).toBe(true);
    });
  });
});
