// @archon-test-isolated
import { describe, mock, beforeEach, afterEach, it, expect, spyOn } from 'bun:test';
import { join } from 'path';
import { tmpdir } from 'os';
import { mkdir, writeFile, readFile, rm, symlink, readlink, readdir } from 'fs/promises';
import { existsSync } from 'fs';
import * as fsPromises from 'node:fs/promises';
import { snapshotCheckout, checkoutSnapshotExcludes } from './checkout-guard';
import * as git from '@archon/git';
import { removeTempTree } from '@archon/paths/test-utils';
import { dagNodeSchema, type ExecNode, type DagNode, type WorkflowRun } from '../schemas';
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
    checkout: 'read-only' | 'mutating' | 'unset',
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
      ...(checkout === 'unset' ? {} : { mutates_checkout: checkout === 'mutating' }),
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

  const cleanupWarnings = (
    deps: ReturnType<typeof createMockDeps>
  ): Array<{ workflow_run_id: string; step_name?: string; warnings: string[] }> => {
    const calls = (deps.store.createWorkflowEvent as ReturnType<typeof mock>).mock.calls as Array<
      [
        {
          workflow_run_id: string;
          event_type: string;
          step_name?: string;
          data?: { warnings?: string[] };
        },
      ]
    >;
    return calls
      .filter(([e]) => e.event_type === 'workflow_cleanup_warning')
      .map(([e]) => ({
        workflow_run_id: e.workflow_run_id,
        step_name: e.step_name,
        warnings: e.data?.warnings ?? [],
      }));
  };

  // Where a moved scratch file went: its node's single invocation directory.
  const scratchCopy = async (nodeId: string, path: string): Promise<string> => {
    const root = join(testDir, 'artifacts', 'checkout-scratch', nodeId);
    const invocations = await readdir(root);
    expect(invocations).toHaveLength(1);
    return join(root, invocations[0], path);
  };

  // A committed file, so editing it is a tracked change and never scratch.
  const initRepoWithTracked = async (): Promise<void> => {
    await writeFile(join(testDir, 'tracked.txt'), 'clean');
    await initRepo(testDir);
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
    const deps = await runBashNode('echo untouched', 'read-only');
    expect(nodeFailedError(deps, 'guarded')).toBeUndefined();
  });

  it('a read-only node that edits a tracked file fails naming the node and path', async () => {
    await initRepoWithTracked();
    const deps = await runBashNode('echo edited > tracked.txt', 'read-only');
    expect(nodeFailedError(deps, 'guarded')).toBe(
      'Node `guarded` declared `mutates_checkout: false` but modified the working tree: tracked.txt'
    );
    expect(deps.store.createWorkflowEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event_type: 'node_failed',
        data: expect.objectContaining({ failure_kind: 'output_contract' }),
      })
    );
    expect(deps.store.failWorkflowRun).toHaveBeenCalled();
    expect(deps.store.completeWorkflowRun).not.toHaveBeenCalled();
    expect(cleanupWarnings(deps)).toEqual([]);
  });

  it('a read-only node that deletes a committed file fails', async () => {
    await initRepoWithTracked();
    const deps = await runBashNode('rm tracked.txt', 'read-only');
    expect(nodeFailedError(deps, 'guarded')).toBe(
      'Node `guarded` declared `mutates_checkout: false` but modified the working tree: tracked.txt'
    );
  });

  it('a read-only node that stages a new file fails and leaves it in place', async () => {
    await initRepo(testDir);
    const deps = await runBashNode('echo x > staged.txt && git add staged.txt', 'read-only');
    expect(nodeFailedError(deps, 'guarded')).toBe(
      'Node `guarded` declared `mutates_checkout: false` but modified the working tree: staged.txt'
    );
    expect(existsSync(join(testDir, 'staged.txt'))).toBe(true);
    expect(cleanupWarnings(deps)).toEqual([]);
  });

  it('a read-only node that leaves a new untracked file has it moved out with a warning (#6750)', async () => {
    await initRepo(testDir);
    const deps = await runBashNode('echo scratch > stray.txt', 'read-only');
    expect(nodeFailedError(deps, 'guarded')).toBeUndefined();
    expect(deps.store.createWorkflowEvent).toHaveBeenCalledWith(
      expect.objectContaining({ event_type: 'node_completed', step_name: 'guarded' })
    );
    expect(deps.store.completeWorkflowRun).toHaveBeenCalled();
    expect(existsSync(join(testDir, 'stray.txt'))).toBe(false);
    const dest = await scratchCopy('guarded', 'stray.txt');
    expect(await readFile(dest, 'utf8')).toBe('scratch\n');
    const [warning, ...others] = cleanupWarnings(deps);
    expect(others).toEqual([]);
    expect(warning?.workflow_run_id).toBe('mc-run-id');
    expect(warning?.step_name).toBe('guarded');
    expect(warning?.warnings).toHaveLength(1);
    expect(warning?.warnings[0]).toContain('`stray.txt`');
    expect(warning?.warnings[0]).toContain(dest);
  });

  it('a guarded agent that leaves a new untracked file has it moved out of the checkout', async () => {
    await initRepo(testDir);
    mockSendQueryDag.mockImplementation(async function* () {
      await writeFile(join(testDir, 'prev.json'), '{}');
      yield { type: 'agent_message_chunk', text: 'Verdict: pass.' };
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
              id: 'verdict',
              kind: 'agent',
              source: { kind: 'inline', prompt: 'Give a verdict.' },
              mutates_checkout: false,
            },
          ],
        },
      })
    );
    expect(nodeFailedError(deps, 'verdict')).toBeUndefined();
    expect(deps.store.completeWorkflowRun).toHaveBeenCalled();
    expect(existsSync(join(testDir, 'prev.json'))).toBe(false);
    expect(await readFile(await scratchCopy('verdict', 'prev.json'), 'utf8')).toBe('{}');
    expect(cleanupWarnings(deps)[0]?.warnings[0]).toContain('`prev.json`');
  });

  it('a path ignored before the node and untracked after it is not treated as new', async () => {
    await initRepo(testDir);
    await writeFile(join(testDir, '.git', 'info', 'exclude'), 'local.txt\n');
    await writeFile(join(testDir, 'local.txt'), 'before');
    const deps = await runBashNode(
      'printf "" > .git/info/exclude && echo after > local.txt',
      'read-only'
    );
    expect(nodeFailedError(deps, 'guarded')).toContain('local.txt');
    expect(await readFile(join(testDir, 'local.txt'), 'utf8')).toBe('after\n');
    expect(cleanupWarnings(deps)).toEqual([]);
  });

  it('an earlier copy of a scratch file is never overwritten', async () => {
    await initRepo(testDir);
    const first = await runBashNode('echo one > scratch.txt', 'read-only');
    const second = await runBashNode('echo two > scratch.txt', 'read-only');
    expect(nodeFailedError(first, 'guarded')).toBeUndefined();
    expect(nodeFailedError(second, 'guarded')).toBeUndefined();
    const root = join(testDir, 'artifacts', 'checkout-scratch', 'guarded');
    const copies = await Promise.all(
      (await readdir(root)).map(dir => readFile(join(root, dir, 'scratch.txt'), 'utf8'))
    );
    expect(copies.sort()).toEqual(['one\n', 'two\n']);
  });

  it('a scratch file whose warning cannot be recorded fails the node and stays in place', async () => {
    await initRepo(testDir);
    const deps = createMockDeps();
    const persist = deps.store.persistWorkflowEvent as ReturnType<typeof mock>;
    const original = persist.getMockImplementation();
    persist.mockImplementation(async (event: { event_type: string }) => {
      if (event.event_type === 'workflow_cleanup_warning') throw new Error('store down');
      return original?.(event);
    });
    await executeDagWorkflow(
      dagOptions({
        deps,
        platform: createMockPlatform(),
        conversationId: 'conv-mc',
        workflowRun: makeWorkflowRun('mc-run-id'),
        cwd: testDir,
        workflow: {
          name: 'mc-test',
          nodes: [
            {
              id: 'guarded',
              kind: 'exec',
              runtime: 'sh',
              script: 'touch stray.txt',
              mutates_checkout: false,
            },
          ],
        },
      })
    );
    expect(nodeFailedError(deps, 'guarded')).toBe(
      'Node `guarded` declared `mutates_checkout: false` but modified the working tree: stray.txt'
    );
    expect(existsSync(join(testDir, 'stray.txt'))).toBe(true);
  });

  it('names every moved scratch file, beyond the violation list cap', async () => {
    await initRepo(testDir);
    const deps = await runBashNode('for i in $(seq 1 12); do touch "f$i.txt"; done', 'read-only');
    expect(nodeFailedError(deps, 'guarded')).toBeUndefined();
    const [warning] = cleanupWarnings(deps);
    expect(warning?.warnings).toHaveLength(12);
    for (let i = 1; i <= 12; i++) {
      expect(warning?.warnings.some(w => w.includes(`\`f${i}.txt\``))).toBe(true);
      expect(existsSync(join(testDir, `f${i}.txt`))).toBe(false);
    }
  });

  it('a tracked edit beside a new untracked file fails and moves nothing', async () => {
    await initRepoWithTracked();
    const deps = await runBashNode('echo edited > tracked.txt && touch stray.txt', 'read-only');
    expect(nodeFailedError(deps, 'guarded')).toBe(
      'Node `guarded` declared `mutates_checkout: false` but modified the working tree: stray.txt, tracked.txt'
    );
    expect(existsSync(join(testDir, 'stray.txt'))).toBe(true);
    expect(cleanupWarnings(deps)).toEqual([]);
  });

  it('a change to an untracked file that existed before the node fails and moves nothing', async () => {
    await initRepo(testDir);
    await writeFile(join(testDir, 'existing.txt'), 'before');
    const deps = await runBashNode('echo after > existing.txt', 'read-only');
    expect(nodeFailedError(deps, 'guarded')).toContain('existing.txt');
    expect(await readFile(join(testDir, 'existing.txt'), 'utf8')).toBe('after\n');
    expect(cleanupWarnings(deps)).toEqual([]);
  });

  it('a new ignored file is left alone', async () => {
    await writeFile(join(testDir, '.gitignore'), '*.log\n');
    await initRepo(testDir);
    const deps = await runBashNode('echo x > debug.log', 'read-only');
    expect(nodeFailedError(deps, 'guarded')).toBeUndefined();
    expect(await readFile(join(testDir, 'debug.log'), 'utf8')).toBe('x\n');
    expect(cleanupWarnings(deps)).toEqual([]);
  });

  it('a scratch file that cannot be moved fails the node and stays in place', async () => {
    await initRepo(testDir);
    const copy = spyOn(fsPromises, 'cp').mockRejectedValue(
      Object.assign(new Error('denied'), { code: 'EACCES' })
    );
    try {
      const deps = await runBashNode('touch stray.txt', 'read-only');
      expect(nodeFailedError(deps, 'guarded')).toBe(
        'Node `guarded` declared `mutates_checkout: false` but modified the working tree: stray.txt'
      );
      expect(existsSync(join(testDir, 'stray.txt'))).toBe(true);
      expect(cleanupWarnings(deps)).toEqual([]);
    } finally {
      copy.mockRestore();
    }
  });

  it.skipIf(process.platform === 'win32')(
    'a new untracked symlink is moved as a link, leaving its target alone',
    async () => {
      await writeFile(join(testDir, 'target.txt'), 'target');
      await initRepo(testDir);
      const deps = await runBashNode('ln -s target.txt link', 'read-only');
      expect(nodeFailedError(deps, 'guarded')).toBeUndefined();
      expect(existsSync(join(testDir, 'link'))).toBe(false);
      expect(await readlink(await scratchCopy('guarded', 'link'))).toBe('target.txt');
      expect(await readFile(join(testDir, 'target.txt'), 'utf8')).toBe('target');
    }
  );

  it('detects a same-size edit to an already-dirty tracked file', async () => {
    await writeFile(join(testDir, 'tracked.txt'), 'clean');
    await initRepo(testDir);
    await writeFile(join(testDir, 'tracked.txt'), 'dirty');
    const deps = await runBashNode('printf other > tracked.txt', 'read-only');
    expect(nodeFailedError(deps, 'guarded')).toContain('mutates_checkout: false');
    expect(nodeFailedError(deps, 'guarded')).toContain('tracked.txt');
  });

  it('moves a new file inside an already-untracked directory', async () => {
    await initRepo(testDir);
    await mkdir(join(testDir, 'untracked'));
    await writeFile(join(testDir, 'untracked', 'before.txt'), 'before');
    const deps = await runBashNode('touch untracked/after.txt', 'read-only');
    expect(nodeFailedError(deps, 'guarded')).toBeUndefined();
    expect(existsSync(join(testDir, 'untracked', 'after.txt'))).toBe(false);
    expect(await readFile(join(testDir, 'untracked', 'before.txt'), 'utf8')).toBe('before');
    expect(existsSync(await scratchCopy('guarded', 'untracked/after.txt'))).toBe(true);
    expect(cleanupWarnings(deps)[0]?.warnings[0]).toContain('`untracked/after.txt`');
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
    expect(
      nodeFailedError(await runBashNode('echo untouched', 'read-only'), 'guarded')
    ).toBeUndefined();
  });

  it('names a dirty path removed from status', async () => {
    await initRepo(testDir);
    await writeFile(join(testDir, 'removed.txt'), 'dirty');
    expect(nodeFailedError(await runBashNode('rm removed.txt', 'read-only'), 'guarded')).toContain(
      'removed.txt'
    );
  });

  it('does not retry a checkout violation', async () => {
    await initRepoWithTracked();
    const deps = await runBashNode(
      'mkdir -p "$ARTIFACTS_DIR" && echo attempt >> "$ARTIFACTS_DIR/attempts" && echo edited > tracked.txt',
      'read-only',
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
    'skips the assertion when the %s status exceeds the subprocess output buffer',
    async phase => {
      await initRepo(testDir);
      const execFile = git.execFileAsync;
      let statusCalls = 0;
      const exec = spyOn(git, 'execFileAsync').mockImplementation(async (cmd, args, options) => {
        if (cmd === 'git' && args[0] === 'status' && !args.includes('--ignored=matching')) {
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
        const deps = await runBashNode('touch stray.txt', 'read-only');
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

  it.each(['unset', 'mutating'] as const)(
    'a node with mutates_checkout %s is not checked',
    async checkout => {
      await initRepo(testDir);
      const deps = await runBashNode('touch stray.txt', checkout);
      expect(nodeFailedError(deps, 'guarded')).toBeUndefined();
      expect(existsSync(join(testDir, 'stray.txt'))).toBe(true);
      expect(cleanupWarnings(deps)).toEqual([]);
    }
  );

  it('writes under the engine-owned artifacts dir do not trip the assertion', async () => {
    await initRepo(testDir);
    // executeBashNode injects ARTIFACTS_DIR into the script's environment.
    const deps = await runBashNode(
      'mkdir -p "$ARTIFACTS_DIR" && echo x > "$ARTIFACTS_DIR/out.txt"',
      'read-only'
    );
    expect(nodeFailedError(deps, 'guarded')).toBeUndefined();
  });

  it('a write to a sibling that only shares the artifacts dir name prefix is still seen', async () => {
    await initRepo(testDir);
    const deps = await runBashNode(
      'mkdir -p "${ARTIFACTS_DIR}-old" && echo x > "${ARTIFACTS_DIR}-old/out.txt"',
      'read-only'
    );
    expect(cleanupWarnings(deps)[0]?.warnings[0]).toContain('`artifacts-old/out.txt`');
    expect(existsSync(join(testDir, 'artifacts-old', 'out.txt'))).toBe(false);
  });

  it('outside a git repo the check fails open and the node succeeds', async () => {
    const deps = await runBashNode('touch stray.txt', 'read-only');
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

  // The writer acts only after the reader has started, and the reader exits only after
  // it sees the write, so the write lands inside both nodes' windows.
  const waitForReader = (write: string): string =>
    'i=0; while [ ! -f "$ARTIFACTS_DIR/reader" ]; do i=$((i+1)); ' +
    `[ $i -gt 40 ] && exit 1; sleep 0.1; done; ${write}`;
  const readerUntil = (seen: string, then = 'true'): string =>
    'mkdir -p "$ARTIFACTS_DIR" && touch "$ARTIFACTS_DIR/reader" && i=0; ' +
    `while ! ${seen}; do i=$((i+1)); [ $i -gt 40 ] && exit 1; sleep 0.1; done; ${then}`;

  it('scratch in a concurrent guarded layer is moved once the layer settles', async () => {
    await initRepo(testDir);
    const deps = await runGuardedLayer({
      writer: waitForReader('touch stray.txt'),
      // Still running after the writer finished: the file must not move under it.
      reader: readerUntil('[ -f stray.txt ]', 'sleep 0.5; [ -f stray.txt ]'),
    });
    expect(nodeFailedError(deps, 'writer')).toBeUndefined();
    expect(nodeFailedError(deps, 'reader')).toBeUndefined();
    expect(deps.store.completeWorkflowRun).toHaveBeenCalled();
    expect(existsSync(join(testDir, 'stray.txt'))).toBe(false);
    expect(existsSync(await scratchCopy('reader', 'stray.txt'))).toBe(true);
    const warnings = cleanupWarnings(deps);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.warnings).toHaveLength(1);
    expect(warnings[0]?.warnings[0]).toContain('`stray.txt`');
    expect(warnings[0]?.warnings[0]).toContain('`reader`, `writer`');
  });

  it('any other change in a concurrent guarded layer fails every guarded node whose window it landed in', async () => {
    await initRepoWithTracked();
    const deps = await runGuardedLayer({
      writer: waitForReader('echo edited > tracked.txt'),
      reader: readerUntil('grep -q edited tracked.txt'),
    });
    const writerError = nodeFailedError(deps, 'writer');
    expect(writerError).toContain('tracked.txt');
    expect(writerError).toContain('guarded siblings `reader`');
    expect(writerError).toContain("may not be this node's alone");
    // The innocent reader fails too: one repo-wide snapshot cannot tell whose write it saw.
    const readerError = nodeFailedError(deps, 'reader');
    expect(readerError).toContain('tracked.txt');
    expect(readerError).toContain('guarded siblings `writer`');
  });

  const runWorkflow = async (
    nodes: Parameters<typeof dagOptions>[0]['workflow']['nodes'],
    run: Partial<WorkflowRun> = {},
    workflow: { mutates_checkout?: false } = {}
  ): Promise<ReturnType<typeof createMockDeps>> => {
    const deps = createMockDeps();
    await executeDagWorkflow(
      dagOptions({
        deps,
        platform: createMockPlatform(),
        conversationId: 'conv-mc',
        cwd: testDir,
        workflowRun: makeWorkflowRun('mc-run-id', run),
        workflow: { name: 'mc-test', nodes, ...workflow },
      })
    );
    return deps;
  };

  const failedStep = (
    deps: ReturnType<typeof createMockDeps>,
    suffix: string
  ): string | undefined => {
    const calls = (deps.store.createWorkflowEvent as ReturnType<typeof mock>).mock.calls as Array<
      [{ event_type: string; step_name?: string; data?: { error?: string } }]
    >;
    return calls.find(([e]) => e.event_type === 'node_failed' && e.step_name?.endsWith(suffix))?.[0]
      .data?.error;
  };

  const strayNode: ExecNode = {
    id: 'guarded',
    kind: 'exec',
    runtime: 'sh',
    script: 'touch stray.txt',
    mutates_checkout: false,
  };

  it.each([
    ['a sub-run sharing its parent checkout', { parent_run_id: 'parent' }, {}, false],
    [
      'a sub-run in a checkout of its own',
      { parent_run_id: 'parent', metadata: { isolation_env_id: 'env' } },
      {},
      true,
    ],
    ['a run without the path lock', {}, { mutates_checkout: false as const }, false],
  ])(
    '%s: moves scratch only when no other run can write the checkout',
    async (_, run, workflow, moves) => {
      await initRepo(testDir);
      const deps = await runWorkflow([strayNode], run, workflow);
      expect(existsSync(join(testDir, 'stray.txt'))).toBe(!moves);
      expect(cleanupWarnings(deps)).toHaveLength(moves ? 1 : 0);
      if (!moves) {
        expect(nodeFailedError(deps, 'guarded')).toContain('modified the working tree: stray.txt');
      }
    }
  );

  it.each([
    [1, true],
    [2, false],
  ])('a composed fan-out with max_parallel %d moves scratch: %p', async (maxParallel, moves) => {
    await mkdir(join(testDir, '.archon', 'workflows'), { recursive: true });
    await writeFile(
      join(testDir, '.archon', 'workflows', 'scratch-blk.yaml'),
      `name: scratch-blk
description: block
nodes:
  - id: guarded
    bash: touch stray.txt
    mutates_checkout: false
`
    );
    await initRepo(testDir);
    const deps = await runWorkflow([
      {
        id: 'fan',
        kind: 'compose_fan_out',
        include: 'scratch-blk',
        fan_out: { items: '[1,2]', as: 'item', max_parallel: maxParallel, join: 'all_done' },
      },
    ]);
    expect(existsSync(join(testDir, 'stray.txt'))).toBe(!moves);
    if (moves) {
      expect(failedStep(deps, 'guarded')).toBeUndefined();
      expect(cleanupWarnings(deps)).toHaveLength(2);
    } else {
      // Concurrent instances share the checkout: whichever instance saw the file fails.
      expect(failedStep(deps, 'guarded')).toContain('modified the working tree: stray.txt');
      expect(cleanupWarnings(deps)).toEqual([]);
    }
  });

  it('a guarded node in a nested walk beside a writing sibling never moves its file', async () => {
    await initRepo(testDir);
    const deps = await runWorkflow([
      dagNodeSchema.parse({
        id: 'cycle',
        loop_group: {
          max_iterations: 1,
          until_bash: 'exit 0',
          nodes: [
            {
              id: 'reader',
              bash: 'i=0; while [ ! -f out.txt ]; do i=$((i+1)); [ $i -gt 40 ] && exit 1; sleep 0.1; done',
              mutates_checkout: false,
            },
          ],
        },
      }),
      { id: 'writer', kind: 'exec', runtime: 'sh', script: 'sleep 0.3; echo out > out.txt' },
    ]);
    expect(failedStep(deps, 'reader')).toContain('modified the working tree: out.txt');
    expect(await readFile(join(testDir, 'out.txt'), 'utf8')).toBe('out\n');
    expect(cleanupWarnings(deps)).toEqual([]);
  });

  it.each([
    ['and commits it', ' && git -c user.email=t@t -c user.name=t commit -qm untrack'],
    ['without committing', ''],
  ])(
    'a node that untracks a clean tracked file %s fails and leaves it in place',
    async (_, tail) => {
      await initRepoWithTracked();
      const deps = await runBashNode(`git rm -q --cached tracked.txt${tail}`, 'read-only');
      expect(nodeFailedError(deps, 'guarded')).toContain('modified the working tree: tracked.txt');
      expect(await readFile(join(testDir, 'tracked.txt'), 'utf8')).toBe('clean');
      expect(cleanupWarnings(deps)).toEqual([]);
    }
  );

  it.each([
    ['stages', 'git add stray.txt'],
    ['ignores', 'echo stray.txt >> .git/info/exclude'],
  ])(
    'a sibling that %s a nominated file after it was reported keeps it in place',
    async (_, act) => {
      await initRepo(testDir);
      const deps = await runGuardedLayer({
        writer: 'touch stray.txt',
        // Fails, so its own check never runs: only the layer's settlement can see the change.
        reader:
          'i=0; while [ ! -f stray.txt ]; do i=$((i+1)); [ $i -gt 40 ] && exit 1; sleep 0.1; done; ' +
          `sleep 0.5; ${act}; exit 1`,
      });
      expect(nodeFailedError(deps, 'writer')).toContain('stray.txt');
      expect(existsSync(join(testDir, 'stray.txt'))).toBe(true);
      expect(cleanupWarnings(deps)).toEqual([]);
    }
  );

  it('a layer settlement failure keeps a later all_done approval from pausing', async () => {
    await initRepo(testDir);
    const deps = createMockDeps();
    const persist = deps.store.persistWorkflowEvent as ReturnType<typeof mock>;
    const original = persist.getMockImplementation();
    persist.mockImplementation(async (event: { event_type: string }) => {
      if (event.event_type === 'workflow_cleanup_warning') throw new Error('store down');
      return original?.(event);
    });
    await executeDagWorkflow(
      dagOptions({
        deps,
        platform: createMockPlatform(),
        conversationId: 'conv-mc',
        cwd: testDir,
        workflowRun: makeWorkflowRun('mc-run-id'),
        workflow: {
          name: 'mc-test',
          nodes: [
            dagNodeSchema.parse({
              id: 'cycle',
              loop_group: {
                max_iterations: 1,
                until_bash: 'exit 1',
                nodes: [
                  { id: 'writer', bash: 'touch stray.txt', mutates_checkout: false },
                  { id: 'reader', bash: 'echo read', mutates_checkout: false },
                  {
                    id: 'pause',
                    approval: { message: 'Decide' },
                    depends_on: ['writer', 'reader'],
                    trigger_rule: 'all_done',
                  },
                ],
              },
            }),
          ],
        },
      })
    );
    expect(failedStep(deps, 'writer')).toContain('stray.txt');
    expect(deps.store.pauseWorkflowRun).not.toHaveBeenCalled();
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
    await initRepoWithTracked();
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
            guarded('writer', 'echo edited > tracked.txt', ['first', 'second']),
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
    expect(error).toContain('tracked.txt');
    expect(error).not.toContain('first');
    expect(error).not.toContain('second');
  });

  it('a violation on resume names no sibling reused from the prior run', async () => {
    await initRepoWithTracked();
    const deps = await runGuardedLayer(
      { writer: 'echo edited > tracked.txt', cachedA: 'echo a', cachedB: 'echo b' },
      new Map([
        ['cachedA', { output: 'a' }],
        ['cachedB', { output: 'b' }],
      ])
    );
    const error = nodeFailedError(deps, 'writer');
    expect(error).toContain('tracked.txt');
    expect(error).not.toContain('cachedA');
    expect(error).not.toContain('cachedB');
  });

  it('non-ASCII paths under excluded dirs do not trip the assertion', async () => {
    await initRepo(testDir);
    const deps = await runBashNode(
      'mkdir -p "$ARTIFACTS_DIR/日本語" && echo x > "$ARTIFACTS_DIR/日本語/out.txt"',
      'read-only'
    );
    expect(nodeFailedError(deps, 'guarded')).toBeUndefined();
  });
});
