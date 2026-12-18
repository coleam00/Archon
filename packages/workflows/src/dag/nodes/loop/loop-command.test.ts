// @archon-test-isolated
import { providerRegistry } from '@archon/providers';
import { describe, it, expect, beforeEach, afterEach, mock, spyOn } from 'bun:test';
import { mkdir, writeFile } from 'fs/promises';
import * as fs from 'fs/promises';
import { removeTempTree } from '@archon/paths/test-utils';
import { unlinkSync } from 'fs';
import { dirname, join, relative, sep } from 'path';
import { tmpdir } from 'os';
import {
  createMockStore,
  mockClaudeCapabilities,
  mockSendQueryDag,
  mockGetAgentProviderDag,
  createMockDeps,
  createMockPlatform,
  dagOptions,
  makeWorkflowRun,
} from '../../test-utils';
import { executeDagWorkflow } from '../../../dag-executor';
import type { DagNode } from '../../../schemas';
import { discoverWorkflows } from '../../../workflow-discovery';
import {
  COMPILED_LOOP_COMMAND,
  type CompiledLoopCommand,
  type LoopWithCompiledCommand,
} from '../../../compiled-command';

describe('loop.command (command-file-backed loop nodes)', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = join(
      tmpdir(),
      `dag-resume-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    const commandsDir = join(testDir, '.archon', 'commands');
    await mkdir(commandsDir, { recursive: true });
    await writeFile(join(commandsDir, 'step1.md'), 'Step 1 prompt');
    await writeFile(join(commandsDir, 'step2.md'), 'Step 2 prompt using $step1.output');

    mockSendQueryDag.mockClear();
    mockGetAgentProviderDag.mockClear();

    mockSendQueryDag.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: 'AI response' };
      yield { type: 'result', sessionId: 'session-id' };
    });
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

  // ─── loop.command (command-file-backed loop nodes) ──────────────────────
  //
  // Hidden mechanics these tests pin down:
  //   • The command file is read ONCE per run/node — loaded at node start,
  //     reused for every iteration.
  //   • A missing / empty / unsafe `loop.command` fails the node *before*
  //     any iteration runs — no `sendQuery` call, one `node_failed` event
  //     with an actionable error. The schema's superRefine catches unsafe
  //     names at parse, but a hand-constructed workflow can bypass parse;
  //     these tests exercise the executor's defense-in-depth branch.
  //   • Loop variable substitution (`$LOOP_PREV_OUTPUT` and the standard
  //     workflow vars) applies to the loaded command-file text identically to
  //     inline `loop.prompt` text.

  it('reads loop.command file once at node start, not per iteration', async () => {
    // Regression guard for the "load once, reuse" invariant. We write a
    // command file, run iteration 1, delete the file synchronously inside
    // the mock generator, and confirm iteration 2 still runs successfully.
    // If the executor re-read the file per iteration, the load would fail
    // on iteration 2 and surface as `node_failed` / `loop_iteration_failed`.
    const cmdPath = join(testDir, '.archon', 'commands', 'read-once-loop.md');
    await writeFile(cmdPath, 'Command-loaded loop body. iter prev=<<$LOOP_PREV_OUTPUT>>');

    let callCount = 0;
    mockSendQueryDag.mockImplementation(async function* () {
      callCount++;
      if (callCount === 1) {
        // Delete the source file *during* iteration 1 so it is gone by the
        // time iteration 2 begins. Synchronous unlink ensures the file is
        // removed before the next `for await` yield resumes the loop body.
        unlinkSync(cmdPath);
        yield { type: 'agent_message_chunk', text: 'iter1 work output' };
        yield { type: 'result', sessionId: 'sid-once-1' };
      } else {
        yield { type: 'agent_message_chunk', text: 'iter2 done.' };
        yield { type: 'result', sessionId: 'sid-once-2' };
      }
    });

    const store = createMockStore();
    const mockDeps = createMockDeps(store);
    const platform = createMockPlatform();
    const workflowRun = makeWorkflowRun();

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        platform,
        cwd: testDir,
        workflow: {
          name: 'loop-cmd-read-once',
          nodes: [
            {
              id: 'read-once-loop',
              kind: 'loop',
              loop: {
                command: 'read-once-loop',
                // Iteration 2 is the first to see a previous output.
                until_bash: 'test -n "${LOOP_PREV_OUTPUT:-}"',
                max_iterations: 5,
                fresh_context: true,
              },
            } as unknown as DagNode,
          ],
        },
        workflowRun,
      })
    );

    // Both iterations ran — the mid-run deletion did not break iteration 2.
    expect(mockSendQueryDag.mock.calls.length).toBe(2);
    // No failure events of any kind.
    const eventCalls = (store.createWorkflowEvent as ReturnType<typeof mock>).mock.calls;
    const failedEvents = eventCalls.filter((call: unknown[]) => {
      const evt = (call[0] as Record<string, unknown>).event_type as string;
      return evt === 'node_failed' || evt === 'loop_iteration_failed';
    });
    expect(failedEvents).toHaveLength(0);
    // Both iterations received the *same* file body as their prompt template
    // — proving the file contents were loaded once and reused, not re-read.
    expect(mockSendQueryDag.mock.calls[0][0] as string).toContain('Command-loaded loop body.');
    expect(mockSendQueryDag.mock.calls[1][0] as string).toContain('Command-loaded loop body.');
    // node_started carries the command name so the event stream identifies
    // command-backed loops without reading the workflow YAML.
    const started = eventCalls.find(
      (call: unknown[]) =>
        (call[0] as Record<string, unknown>).event_type === 'node_started' &&
        (call[0] as Record<string, unknown>).step_name === 'read-once-loop'
    );
    expect(started).toBeDefined();
    const startedData = (started![0] as Record<string, unknown>).data as Record<string, unknown>;
    expect(startedData.command).toBe('read-once-loop');
  });

  it('CHECK-24 a loop turn runs the shared packaged command', async () => {
    const pack = join(testDir, '.archon', 'workflows', 'pack');
    const commandDir = join(pack, '.shared', 'commands');
    const flowDir = join(pack, 'repeat');
    await mkdir(commandDir, { recursive: true });
    await mkdir(flowDir, { recursive: true });
    await writeFile(join(commandDir, 'turn.md'), 'Shared loop prompt.');
    await writeFile(
      join(flowDir, 'repeat.yaml'),
      [
        'name: repeat',
        'description: Shared command loop.',
        'nodes:',
        '  - id: repeat',
        '    loop:',
        '      command: turn',
        '      until_bash: "true"',
        '      max_iterations: 1',
      ].join('\n')
    );
    const { workflows, errors } = await discoverWorkflows(testDir, {
      providers: providerRegistry,
      loadDefaults: false,
    });
    expect(errors).toEqual([]);
    const workflow = workflows.find(entry => entry.workflow.name === 'repeat')!.workflow;
    mockSendQueryDag.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: 'Turn done.' };
      yield { type: 'result', sessionId: 'turn-1' };
    });
    const store = createMockStore();
    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        cwd: testDir,
        workflowRun: makeWorkflowRun(),
        workflow: { name: workflow.name, nodes: [...workflow.nodes] },
      })
    );
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    expect(store.completeWorkflowRun).toHaveBeenCalled();
    expect(mockSendQueryDag.mock.calls).toHaveLength(1);
    expect(mockSendQueryDag.mock.calls[0]?.[0]).toContain('Shared loop prompt.');
  });

  // `empty`: the files are emptied after discovery, as for a run admitted before they were.
  it.each(['missing', 'empty', 'unreadable'])(
    'CHECK-25 INTEG-8 %s packaged commands fail ordinary nodes and loop turns before calling a provider',
    async scenario => {
      const pack = join(testDir, '.archon', 'workflows', 'pack');
      const shared = join(pack, '.shared', 'commands', 'review.md');
      const ownPaths = ['ordinary', 'loop'].map(folder =>
        join(pack, folder, 'commands', 'review.md')
      );
      const definitions = {
        ordinary: [{ id: 'ordinary', command: 'review' }],
        loop: [{ id: 'loop', loop: { command: 'review', until_bash: 'true', max_iterations: 2 } }],
        caller: [{ id: 'include', include: 'loop' }],
      };
      for (const [name, nodes] of Object.entries(definitions)) {
        const file = join(pack, name, `${name}.yaml`);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(
          file,
          JSON.stringify({ name, description: 'Packaged command fixture', nodes })
        );
      }
      if (scenario !== 'missing') {
        await mkdir(dirname(shared), { recursive: true });
        await writeFile(shared, 'must never reach a provider');
      }
      if (scenario !== 'missing') {
        for (const path of ownPaths) {
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, 'own prompt');
        }
      }
      const read = fs.readFile;
      const unreadable =
        scenario === 'unreadable'
          ? spyOn(fs, 'readFile').mockImplementation((async (path, options) => {
              if (typeof path === 'string' && ownPaths.includes(path)) {
                throw Object.assign(new Error('blocked command read'), { code: 'EACCES' });
              }
              return read(path, options);
            }) as typeof fs.readFile)
          : undefined;
      try {
        const { workflows, errors } = await discoverWorkflows(testDir, {
          providers: providerRegistry,
          loadDefaults: false,
        });
        expect(errors).toEqual([]);
        if (scenario === 'empty') await Promise.all(ownPaths.map(path => writeFile(path, '  \n')));
        for (const [name, nodeId, own] of [
          ['ordinary', 'ordinary', ownPaths[0]!],
          ['loop', 'loop', ownPaths[1]!],
          ['caller', 'include__loop', ownPaths[1]!],
        ]) {
          // An included loop compiled its body when it loaded, before the file was emptied.
          if (scenario === 'empty' && name === 'caller') continue;
          const workflow = workflows.find(entry => entry.workflow.name === name)!.workflow;
          const store = createMockStore();
          await executeDagWorkflow(
            dagOptions({
              deps: createMockDeps(store),
              cwd: testDir,
              workflow: { name: workflow.name, nodes: [...workflow.nodes] },
              workflowRun: makeWorkflowRun(),
            })
          );
          expect(mockSendQueryDag).not.toHaveBeenCalled();
          expect(store.failWorkflowRun).toHaveBeenCalled();
          const events = store.createWorkflowEvent.mock.calls.map(([event]) => event);
          const failed = events.find(
            event => event.event_type === 'node_failed' && event.step_name === nodeId
          );
          const error = String(failed?.data?.error);
          // An empty command is named by its path in the pack, the same live or captured,
          // and with `/` separators on every platform.
          expect(error).toContain(
            scenario === 'empty' ? relative(dirname(pack), own).split(sep).join('/') : own
          );
          if (scenario === 'missing') expect(error).toContain(shared);
        }
      } finally {
        unreadable?.mockRestore();
      }
    }
  );

  it('fails fast with node_failed when loop.command names a missing file', async () => {
    // Schema rejection at parse only fires when the workflow is parsed via
    // the loader; a hand-constructed workflow bypasses that. The runtime
    // guard inside `executeLoopNode` must catch the missing command and
    // fail the node before iteration 1 runs.
    const store = createMockStore();
    const mockDeps = createMockDeps(store);
    const platform = createMockPlatform();
    const workflowRun = makeWorkflowRun();

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        platform,
        cwd: testDir,
        workflow: {
          name: 'loop-cmd-missing',
          nodes: [
            {
              id: 'missing-loop',
              kind: 'loop',
              loop: {
                fresh_context: false,
                command: 'does-not-exist-anywhere',
                until_bash: 'true',
                max_iterations: 3,
              },
            } as unknown as DagNode,
          ],
        },
        workflowRun,
      })
    );

    // sendQuery must never have been invoked — load failed pre-iteration.
    expect(mockSendQueryDag.mock.calls.length).toBe(0);
    // `node_failed` event was emitted with the actionable message.
    const eventCalls = (store.createWorkflowEvent as ReturnType<typeof mock>).mock.calls;
    const failed = eventCalls.find(
      (call: unknown[]) =>
        (call[0] as Record<string, unknown>).event_type === 'node_failed' &&
        (call[0] as Record<string, unknown>).step_name === 'missing-loop'
    );
    expect(failed).toBeDefined();
    const data = (failed![0] as Record<string, unknown>).data as Record<string, unknown>;
    expect(String(data.error)).toContain('not found');
    // The failing command name must travel with the event so consumers of the
    // event stream see the same context as the structured log.
    expect(data.command).toBe('does-not-exist-anywhere');

    // node_started must be paired with node_failed even when the failure is
    // pre-iteration — same lifecycle contract as bash and script nodes.
    const started = eventCalls.find(
      (call: unknown[]) =>
        (call[0] as Record<string, unknown>).event_type === 'node_started' &&
        (call[0] as Record<string, unknown>).step_name === 'missing-loop'
    );
    expect(started).toBeDefined();
  });

  it('fails fast with node_failed when loop.command target file is empty', async () => {
    // An empty command file is a load-time failure in `loadCommandPrompt`
    // (same as for `command:` nodes). The loop must fail with the empty-file
    // diagnostic before iteration 1.
    await writeFile(join(testDir, '.archon', 'commands', 'empty-loop.md'), '');

    const store = createMockStore();
    const mockDeps = createMockDeps(store);
    const platform = createMockPlatform();
    const workflowRun = makeWorkflowRun();

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        platform,
        cwd: testDir,
        workflow: {
          name: 'loop-cmd-empty',
          nodes: [
            {
              id: 'empty-loop',
              kind: 'loop',
              loop: {
                fresh_context: false,
                command: 'empty-loop',
                until_bash: 'true',
                max_iterations: 3,
              },
            } as unknown as DagNode,
          ],
        },
        workflowRun,
      })
    );

    expect(mockSendQueryDag.mock.calls.length).toBe(0);
    const eventCalls = (store.createWorkflowEvent as ReturnType<typeof mock>).mock.calls;
    const failed = eventCalls.find(
      (call: unknown[]) =>
        (call[0] as Record<string, unknown>).event_type === 'node_failed' &&
        (call[0] as Record<string, unknown>).step_name === 'empty-loop'
    );
    expect(failed).toBeDefined();
    const data = (failed![0] as Record<string, unknown>).data as Record<string, unknown>;
    expect(String(data.error)).toContain('empty');
    expect(data.command).toBe('empty-loop');
  });

  it('fails fast with node_failed when loop.command is an unsafe name', async () => {
    // The loop schema's superRefine rejects `'../escape'` at parse, but a
    // programmatically-constructed workflow bypasses parse. The executor
    // branch must still flag this via `isValidCommandName` inside
    // `loadCommandPrompt` rather than attempting any file resolution.
    const store = createMockStore();
    const mockDeps = createMockDeps(store);
    const platform = createMockPlatform();
    const workflowRun = makeWorkflowRun();

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        platform,
        cwd: testDir,
        workflow: {
          name: 'loop-cmd-unsafe',
          nodes: [
            {
              id: 'unsafe-loop',
              kind: 'loop',
              loop: {
                fresh_context: false,
                command: '../escape',
                until_bash: 'true',
                max_iterations: 3,
              },
            } as unknown as DagNode,
          ],
        },
        workflowRun,
      })
    );

    expect(mockSendQueryDag.mock.calls.length).toBe(0);
    const eventCalls = (store.createWorkflowEvent as ReturnType<typeof mock>).mock.calls;
    const failed = eventCalls.find(
      (call: unknown[]) =>
        (call[0] as Record<string, unknown>).event_type === 'node_failed' &&
        (call[0] as Record<string, unknown>).step_name === 'unsafe-loop'
    );
    expect(failed).toBeDefined();
    const data = (failed![0] as Record<string, unknown>).data as Record<string, unknown>;
    expect(String(data.error)).toContain('Invalid command name');
    expect(data.command).toBe('../escape');
  });

  it('applies $LOOP_PREV_OUTPUT substitution to command-loaded text', async () => {
    // Loop variable substitution applies to command-loaded prompt text
    // identically to inline prompt text: `$LOOP_PREV_OUTPUT` is embedded in
    // the command file body, and the prompt actually sent to the AI must
    // substitute it the same way the
    // inline-prompt tests verify for `loop.prompt`. The body itself must
    // appear in the sent prompt — proof the file contents (not the YAML
    // node body) flow through `substituteWorkflowVariables`.
    await writeFile(
      join(testDir, '.archon', 'commands', 'subst-loop.md'),
      'Cmd-file body. PREV=<<$LOOP_PREV_OUTPUT>>'
    );

    let callCount = 0;
    mockSendQueryDag.mockImplementation(async function* () {
      callCount++;
      if (callCount === 1) {
        yield { type: 'agent_message_chunk', text: 'iter1 result text' };
        yield { type: 'result', sessionId: 'sid-subst-1' };
      } else {
        yield { type: 'agent_message_chunk', text: 'done.' };
        yield { type: 'result', sessionId: 'sid-subst-2' };
      }
    });

    const mockDeps = createMockDeps();
    const platform = createMockPlatform();
    const workflowRun = makeWorkflowRun();

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        platform,
        cwd: testDir,
        workflow: {
          name: 'loop-cmd-subst',
          nodes: [
            {
              id: 'subst-loop',
              kind: 'loop',
              loop: {
                command: 'subst-loop',
                // Iteration 2 is the first to see a previous output.
                until_bash: 'test -n "${LOOP_PREV_OUTPUT:-}"',
                max_iterations: 5,
                fresh_context: true,
              },
            } as unknown as DagNode,
          ],
        },
        workflowRun,
      })
    );

    expect(mockSendQueryDag.mock.calls.length).toBe(2);
    const promptIter1 = mockSendQueryDag.mock.calls[0][0] as string;
    const promptIter2 = mockSendQueryDag.mock.calls[1][0] as string;
    // The file body is what reached the AI — not the YAML inline-prompt path.
    expect(promptIter1).toContain('Cmd-file body.');
    expect(promptIter2).toContain('Cmd-file body.');
    // Iteration 1: PREV substitutes to empty (no prior output).
    expect(promptIter1).toContain('PREV=<<>>');
    // Iteration 2: PREV carries iteration 1's cleaned output.
    expect(promptIter2).toContain('PREV=<<iter1 result text>>');
  });

  it('fails before provider invocation when compiled loop metadata is malformed', async () => {
    const loop: Extract<DagNode, { loop: unknown }>['loop'] & LoopWithCompiledCommand = {
      command: 'malformed-compiled-command',
      until_bash: 'true',
      max_iterations: 1,
      fresh_context: false,
    };
    loop[COMPILED_LOOP_COMMAND] = {} as CompiledLoopCommand;
    const store = createMockStore();

    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        cwd: testDir,
        workflow: {
          name: 'malformed-compiled-command-workflow',
          nodes: [{ id: 'repeat', kind: 'loop', loop }],
        },
        workflowRun: makeWorkflowRun('malformed-compiled-command-run'),
      })
    );

    expect(mockSendQueryDag).not.toHaveBeenCalled();
    const failures = (store.createWorkflowEvent as ReturnType<typeof mock>).mock.calls.filter(
      (call: unknown[]) => (call[0] as Record<string, unknown>).event_type === 'node_failed'
    );
    expect(failures).toHaveLength(1);
    expect((failures[0]?.[0] as { data: { error: string } }).data.error).toContain(
      'malformed compiled command metadata'
    );
  });
});
