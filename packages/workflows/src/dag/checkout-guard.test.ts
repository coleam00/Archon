// @archon-test-isolated
import { describe, mock, beforeEach, afterEach, it, expect, spyOn } from 'bun:test';
import { join } from 'path';
import { tmpdir } from 'os';
import { mkdir, writeFile, readFile, rm, symlink, readdir } from 'fs/promises';
import { existsSync } from 'fs';
import * as fsPromises from 'node:fs/promises';
import {
  assertCheckoutUntouched,
  checkoutSnapshotExcludes,
  snapshotCheckout,
  snapshotGuardedNode,
} from './checkout-guard';
import { finishNodeExecution, newNodeInvocation, startNodeExecution } from '../node-execution';
import { serializeNodeOutput } from '../node-record-serialization';
import * as git from '@archon/git';
import * as scriptTools from './nodes/agent/script-tools';
import { RunSourceUnreadableError } from './node-source';
import { removeTempTree } from '@archon/paths/test-utils';
import { dagNodeSchema, type AgentNode, type ExecNode, type DagNode } from '../schemas';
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
      const excludes = checkoutSnapshotExcludes(parent, {
        artifactsDir: join(parent, 'artifacts'),
        stateDir: join(parent, 'state'),
        logDir: join(parent, 'logs'),
      });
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
    'skips the assertion when the %s status exceeds the subprocess output buffer',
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
        expect(statusCalls).toBe(phase === 'before' ? 1 : 2);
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

  it('a write in a parallel layer of guarded agents fails only the writer, in its own copy', async () => {
    await writeFile(join(testDir, 'a.txt'), 'clean\n');
    await initRepo(testDir);
    await writeFile(join(testDir, 'a.txt'), 'dirty\n');
    // Every node starts before the write and ends after it, so the write lands inside all
    // three windows: in one shared checkout it would fail all three.
    let started = 0;
    let allStarted!: () => void;
    const meet = new Promise<void>(resolve => (allStarted = resolve));
    let written!: () => void;
    const wrote = new Promise<void>(resolve => (written = resolve));
    const cwds: string[] = [];
    mockSendQueryDag.mockImplementation(async function* (prompt: string, cwd: string) {
      cwds.push(cwd);
      if (++started === 3) allStarted();
      await meet;
      if (prompt === 'write') {
        await writeFile(join(cwd, 'a.txt'), 'changed\n');
        written();
      }
      await wrote;
      // The writer claims it changed nothing: the guard reads the tree, not the message.
      yield {
        type: 'agent_message_chunk',
        text: prompt === 'write' ? 'No files changed.' : prompt,
      };
      yield { type: 'result', sessionId: 'dag-session-id' };
    });
    const agent = (id: string, prompt: string): DagNode => ({
      id,
      kind: 'agent',
      source: { kind: 'inline', prompt },
      mutates_checkout: false,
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
          name: 'guarded-agents',
          nodes: [
            agent('writer', 'write'),
            agent('first', 'one'),
            agent('second', 'two'),
            {
              id: 'joined',
              kind: 'exec',
              runtime: 'sh',
              depends_on: ['first', 'second'],
              script:
                'a=$first.output; b=$second.output; mkdir -p "$ARTIFACTS_DIR" && ' +
                'printf "%s|%s" "$a" "$b" > "$ARTIFACTS_DIR/joined.txt"',
            },
          ],
        },
      })
    );
    expect(cwds).toHaveLength(3);
    expect(cwds).not.toContain(testDir);
    const writerError = nodeFailedError(deps, 'writer');
    expect(writerError).toContain('a.txt');
    expect(writerError).not.toContain('first');
    expect(writerError).not.toContain('second');
    expect(nodeFailedError(deps, 'first')).toBeUndefined();
    expect(nodeFailedError(deps, 'second')).toBeUndefined();
    // The readers' own results reach the node after the layer.
    expect(await readFile(join(testDir, 'artifacts', 'joined.txt'), 'utf-8')).toBe('one|two');
    // The real checkout keeps its own bytes of the already-dirty file.
    expect(await readFile(join(testDir, 'a.txt'), 'utf-8')).toBe('dirty\n');
    const { stdout } = await git.execFileAsync('git', ['worktree', 'list', '--porcelain'], {
      cwd: testDir,
    });
    expect(stdout.match(/^worktree /gm)).toHaveLength(1);
  });

  it('a write through a workspace link in ignored data stays in the copy', async () => {
    await writeFile(join(testDir, '.gitignore'), 'node_modules/\nartifacts/\nstate/\nlogs/\n');
    await mkdir(join(testDir, 'packages', 'lib'), { recursive: true });
    await writeFile(join(testDir, 'packages', 'lib', 'index.js'), 'source\n');
    await writeFile(join(testDir, 'root.txt'), 'root\n');
    await initRepo(testDir);
    // Workspace packages as Bun and npm install them: relative links under node_modules,
    // one of them to the project root itself.
    await mkdir(join(testDir, 'node_modules', '@scope'), { recursive: true });
    await symlink('../../packages/lib', join(testDir, 'node_modules', '@scope', 'lib'));
    await symlink('..', join(testDir, 'node_modules', 'self'));
    await writeFile(join(testDir, 'node_modules', 'dep.js'), 'dep\n');
    const deps = await runGuardedLayer({
      writer:
        'i=0; while [ ! -f "$ARTIFACTS_DIR/reader" ]; do i=$((i+1)); ' +
        '[ $i -gt 40 ] && exit 1; sleep 0.1; done; ' +
        'echo x >> node_modules/@scope/lib/index.js && echo x >> node_modules/self/root.txt && ' +
        'touch "$ARTIFACTS_DIR/wrote"',
      reader:
        'mkdir -p "$ARTIFACTS_DIR" && touch "$ARTIFACTS_DIR/reader" && i=0; ' +
        'while [ ! -f "$ARTIFACTS_DIR/wrote" ]; do i=$((i+1)); [ $i -gt 40 ] && exit 1; sleep 0.1; done; ' +
        'cat node_modules/dep.js > "$ARTIFACTS_DIR/dep.txt"',
    });
    const writerError = nodeFailedError(deps, 'writer');
    expect(writerError).toContain('packages/lib/index.js');
    expect(writerError).toContain('root.txt');
    expect(writerError).not.toContain('reader');
    expect(nodeFailedError(deps, 'reader')).toBeUndefined();
    expect(await readFile(join(testDir, 'artifacts', 'dep.txt'), 'utf-8')).toBe('dep\n');
    expect(await readFile(join(testDir, 'packages', 'lib', 'index.js'), 'utf-8')).toBe('source\n');
    expect(await readFile(join(testDir, 'root.txt'), 'utf-8')).toBe('root\n');
  });

  it('a checkout with a checked-out submodule keeps one shared checkout', async () => {
    const sub = `${testDir}-sub`;
    await mkdir(sub);
    try {
      await writeFile(join(sub, 'lib.txt'), 'in submodule\n');
      await initRepo(sub);
      await initRepo(testDir);
      await git.execFileAsync(
        'git',
        ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'sub'],
        { cwd: testDir }
      );
      const read = 'mkdir -p "$ARTIFACTS_DIR" && cat sub/lib.txt > "$ARTIFACTS_DIR/$1.txt"';
      const deps = await runGuardedLayer({
        first: read.replaceAll('$1', 'first'),
        second: read.replaceAll('$1', 'second'),
      });
      expect(nodeFailedError(deps, 'first')).toBeUndefined();
      expect(nodeFailedError(deps, 'second')).toBeUndefined();
      expect(await readFile(join(testDir, 'artifacts', 'first.txt'), 'utf-8')).toBe(
        'in submodule\n'
      );
    } finally {
      await removeTempTree(sub);
    }
  });

  it('a copied node that throws after its attempt started records that attempt as failed', async () => {
    await initRepo(testDir);
    // An unreadable tool source escapes the node after its attempt started.
    const tools = spyOn(scriptTools, 'createScriptTools').mockImplementation(async () => {
      throw new RunSourceUnreadableError('reader', new Error('source unavailable'));
    });
    try {
      const deps = createMockDeps();
      const agent = (id: string): AgentNode => ({
        id,
        kind: 'agent',
        source: { kind: 'inline', prompt: 'Review.' },
        mutates_checkout: false,
      });
      await executeDagWorkflow(
        dagOptions({
          deps,
          platform: createMockPlatform(),
          conversationId: 'conv-mc',
          workflowRun: makeWorkflowRun('mc-run-id'),
          cwd: testDir,
          workflow: {
            name: 'guarded-agents',
            nodes: [
              {
                ...agent('reader'),
                tools: {
                  lookup: {
                    description: 'Look something up',
                    script: 'lookup',
                    input_schema: { type: 'object', properties: {} },
                    output_schema: { type: 'object', properties: {} },
                  },
                },
              },
              agent('other'),
            ],
          },
        })
      ).catch(() => undefined);
      const reader = (
        (deps.store.createWorkflowEvent as ReturnType<typeof mock>).mock.calls as Array<
          [{ event_type: string; step_name?: string; data?: { attempt?: { id: string } } }]
        >
      )
        .map(([event]) => event)
        .filter(event => event.step_name === 'reader');
      expect(tools).toHaveBeenCalled();
      expect(reader.map(event => event.event_type)).toEqual(['node_started', 'node_failed']);
      // The started attempt is the one that fails, not a second one begun for the failure.
      expect(reader[1].data?.attempt?.id).toBe(reader[0].data?.attempt?.id);
    } finally {
      tools.mockRestore();
    }
  });

  it('a layer where a guarded node resumes a named session keeps one shared checkout', async () => {
    await initRepo(testDir);
    // Providers find a session by the directory it was recorded in.
    const cwds = new Map<string, string>();
    let sessions = 0;
    mockSendQueryDag.mockImplementation(async function* (prompt: string, cwd: string, session) {
      cwds.set(prompt, cwd);
      yield { type: 'agent_message_chunk', text: prompt };
      yield { type: 'result', sessionId: `S${++sessions}`, ...(session ? { resumed: true } : {}) };
    });
    const agent = (id: string, extra: Partial<AgentNode> = {}): AgentNode => ({
      id,
      kind: 'agent',
      source: { kind: 'inline', prompt: id },
      ...extra,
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
          name: 'guarded-resume',
          nodes: [
            agent('source'),
            agent('resumer', {
              depends_on: ['source'],
              context: { resume: 'source' },
              mutates_checkout: false,
            }),
            agent('reader', { depends_on: ['source'], mutates_checkout: false }),
          ],
        },
      })
    );
    expect(nodeFailedError(deps, 'resumer')).toBeUndefined();
    expect(nodeFailedError(deps, 'reader')).toBeUndefined();
    expect(cwds.get('resumer')).toBe(testDir);
    expect(cwds.get('reader')).toBe(testDir);
  });

  it("a copied node sees the checkout's index, working tree and ignored files", async () => {
    await writeFile(join(testDir, '.gitignore'), 'node_modules/\nartifacts/\nstate/\nlogs/\n');
    await writeFile(join(testDir, 'staged.txt'), 'one\n');
    await writeFile(join(testDir, 'deleted.txt'), 'gone\n');
    await initRepo(testDir);
    // An index split into a shared part beside it, as `core.splitIndex` keeps it.
    await git.execFileAsync('git', ['update-index', '--split-index'], { cwd: testDir });
    await writeFile(join(testDir, 'staged.txt'), 'two\n');
    await git.execFileAsync('git', ['add', 'staged.txt'], { cwd: testDir });
    await writeFile(join(testDir, 'staged.txt'), 'three\n');
    await rm(join(testDir, 'deleted.txt'));
    await writeFile(join(testDir, 'untracked.txt'), 'new\n');
    await mkdir(join(testDir, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(join(testDir, 'node_modules', 'pkg', 'i.js'), 'dep\n');
    // A directory that ignores itself, as husky installs `.husky/_`.
    await mkdir(join(testDir, 'hooks', '_'), { recursive: true });
    await writeFile(join(testDir, 'hooks', '_', '.gitignore'), '*\n');
    await writeFile(join(testDir, 'hooks', '_', 'h'), 'hook\n');
    const status = async (cwd: string): Promise<string> =>
      (await git.execFileAsync('git', ['status', '--porcelain'], { cwd })).stdout;
    const before = await status(testDir);
    const look =
      'mkdir -p "$ARTIFACTS_DIR" && { git status --porcelain; cat staged.txt node_modules/pkg/i.js; ' +
      'git diff --cached --name-only; } > "$ARTIFACTS_DIR/$1.txt" && pwd > "$ARTIFACTS_DIR/$1.cwd"';
    const deps = await runGuardedLayer({
      first: look.replaceAll('$1', 'first'),
      second: look.replaceAll('$1', 'second'),
    });
    expect(nodeFailedError(deps, 'first')).toBeUndefined();
    expect(nodeFailedError(deps, 'second')).toBeUndefined();
    const seen = await readFile(join(testDir, 'artifacts', 'first.txt'), 'utf-8');
    expect(seen).toBe(`${before}three\ndep\nstaged.txt\n`);
    expect(await readFile(join(testDir, 'artifacts', 'first.cwd'), 'utf-8')).toEndWith(
      '/checkout\n'
    );
    expect(await status(testDir)).toBe(before);
    expect(existsSync(join(testDir, 'node_modules', 'pkg', 'i.js'))).toBe(true);
    const { stdout } = await git.execFileAsync('git', ['worktree', 'list', '--porcelain'], {
      cwd: testDir,
    });
    expect(stdout.match(/^worktree /gm)).toHaveLength(1);
  });

  it.each([
    [
      'a tracked file now a link',
      async () => {
        await rm(join(testDir, 'a'));
        await symlink('b', join(testDir, 'a'));
      },
    ],
    [
      'a tracked file now a directory',
      async () => {
        await rm(join(testDir, 'a'));
        await mkdir(join(testDir, 'a'));
        await writeFile(join(testDir, 'a', 'new.txt'), 'new\n');
      },
    ],
    [
      'a staged rename',
      async () => {
        await git.execFileAsync('git', ['mv', 'a', 'c'], { cwd: testDir });
      },
    ],
  ])('a checkout whose changes hold %s keeps one shared checkout', async (_shape, change) => {
    await writeFile(join(testDir, 'a'), 'a\n');
    await writeFile(join(testDir, 'b'), 'b\n');
    await initRepo(testDir);
    await change();
    const where = 'mkdir -p "$ARTIFACTS_DIR" && pwd > "$ARTIFACTS_DIR/$1.cwd"';
    const deps = await runGuardedLayer({
      first: where.replaceAll('$1', 'first'),
      second: where.replaceAll('$1', 'second'),
    });
    expect(nodeFailedError(deps, 'first')).toBeUndefined();
    expect(nodeFailedError(deps, 'second')).toBeUndefined();
    expect(await readFile(join(testDir, 'artifacts', 'first.cwd'), 'utf-8')).not.toEndWith(
      '/checkout\n'
    );
  });

  it('a write past its copy into the checkout fails every guarded node whose window it landed in', async () => {
    await initRepo(testDir);
    // The writer names the checkout by its absolute path, so the write lands outside its
    // copy; the reader exits only after it, so the write is inside both windows.
    const stray = join(testDir, 'stray.txt');
    const deps = await runGuardedLayer({
      writer:
        'i=0; while [ ! -f "$ARTIFACTS_DIR/reader" ]; do i=$((i+1)); ' +
        `[ $i -gt 40 ] && exit 1; sleep 0.1; done; touch '${stray}'`,
      reader:
        'mkdir -p "$ARTIFACTS_DIR" && touch "$ARTIFACTS_DIR/reader" && i=0; ' +
        `while [ ! -f '${stray}' ]; do i=$((i+1)); [ $i -gt 40 ] && exit 1; sleep 0.1; done`,
    });
    const writerError = nodeFailedError(deps, 'writer');
    expect(writerError).toContain('stray.txt');
    expect(writerError).toContain('guarded siblings `reader`');
    // One snapshot of the shared checkout cannot tell whose write it saw.
    const readerError = nodeFailedError(deps, 'reader');
    expect(readerError).toContain('stray.txt');
    expect(readerError).toContain('guarded siblings `writer`');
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
        kind: 'loop',
        mutates_checkout: false,
        loop: {
          fresh_context: false,
          prompt: 'Do a task.',
          until_bash: 'touch loop.txt',
          max_iterations: 1,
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
    const commitNew = 'git add c.txt && git -c user.email=t@t -c user.name=t commit -qm c';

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
      expect(nodeFailedError(deps, 'guarded')).toContain('modified the working tree: old.json');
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
        expect(nodeFailedError(deps, 'guarded')).toContain('modified the working tree:');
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
      expect(nodeFailedError(deps, 'guarded')).toBe(
        'Node `guarded` declared `mutates_checkout: false` but modified the working tree: alias.txt, stray.txt'
      );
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

    it('a loop_group body node still fails on a new file: the group may run beside writers', async () => {
      await initRepo(testDir);
      const deps = await run([
        dagNodeSchema.parse({
          id: 'cycle',
          loop_group: {
            max_iterations: 1,
            until_bash: 'exit 0',
            nodes: [{ id: 'body', bash: 'touch stray.txt', mutates_checkout: false }],
          },
        }),
      ]);
      expect(failed(deps, 'body')).toContain('modified the working tree: stray.txt');
      expect(existsSync(join(testDir, 'stray.txt'))).toBe(true);
      expect(warnings(deps)).toEqual([]);
    });

    it.each([
      ['an edit to a tracked file', 'echo edited > tracked.txt', 'tracked.txt', []],
      [
        'a tracked edit beside a new file',
        'echo edited > tracked.txt && touch stray.txt',
        'stray.txt, tracked.txt',
        ['stray.txt'],
      ],
      ['a deletion of a tracked file', 'rm tracked.txt', 'tracked.txt', []],
      ['an untracking of a clean file', 'git rm -q --cached tracked.txt', 'tracked.txt', []],
      ['a staged new file', 'touch staged.txt && git add staged.txt', 'staged.txt', ['staged.txt']],
      [
        'an edit to an untracked file that existed before',
        'echo after > existing.txt',
        'existing.txt',
        ['existing.txt'],
      ],
      [
        'a commit made by the node beside a new file',
        `echo c > c.txt && ${commitNew} && touch stray.txt`,
        'stray.txt',
        ['stray.txt'],
      ],
    ])('%s fails exactly as before and moves nothing', async (_, script, named, kept) => {
      await writeFile(join(testDir, 'tracked.txt'), 'clean');
      await initRepo(testDir);
      await writeFile(join(testDir, 'existing.txt'), 'before');
      const deps = await run([guarded(script)]);
      expect(nodeFailedError(deps, 'guarded')).toBe(
        `Node \`guarded\` declared \`mutates_checkout: false\` but modified the working tree: ${named}`
      );
      for (const path of kept) expect(existsSync(join(testDir, path))).toBe(true);
      expect(warnings(deps)).toEqual([]);
    });

    it('a repository with no commit yet keeps the file and fails', async () => {
      await git.execFileAsync('git', ['init', '-q'], { cwd: testDir });
      const deps = await run([guarded('touch stray.txt')]);
      expect(nodeFailedError(deps, 'guarded')).toContain('modified the working tree: stray.txt');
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
        expect(nodeFailedError(deps, 'guarded')).toContain('modified the working tree: stray.txt');
        expect(existsSync(join(testDir, 'stray.txt'))).toBe(true);
        expect(warnings(deps)).toEqual([]);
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
        stateDir: join(testDir, 'state'),
        guardedLayerSnapshots: new Set(['reader']),
        guardedScratchCleanup: true,
      };
      const before = await snapshotGuardedNode(ctx, node);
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
        before,
        serializeNodeOutput(execution)
      );
      expect(result.state).toBe('failed');
      expect(result.state === 'failed' ? result.error : '').toContain('guarded siblings `reader`');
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
      expect(failed(deps, 'guarded')).toContain('modified the working tree: stray.txt');
      expect(existsSync(join(testDir, 'stray.txt'))).toBe(true);
    });
  });
});
