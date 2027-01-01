// @archon-test-isolated
import { answered } from '../test-support/answered';
import { getLog } from './workflow-shared';
import { heldRunOf } from '@archon/workflows/attention-queue';
import * as chatScope from '../workflow-scope';
import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_TEST_TIMEOUT_MS, trackTempRoots } from '@archon/paths/test-utils';
import {
  getProjectStoragePaths,
  resolveProjectStorageKey,
  projectKeyForCodebase,
} from '@archon/paths/archon-paths';
import { providerRegistry } from '@archon/providers';
import { loadConfig } from '@archon/core/config/config-loader';
import { createWorkflowOperations } from '@archon/core/operations/workflow-operations';
import { attentionQueueSource } from '@archon/core/operations/attention-queue';
import { InProcessWorkflowEngine } from '@archon/workflows/in-process-engine';
import { workflowEventCursor } from '@archon/workflows/store';
import type { AttentionStreamLine } from '@archon/workflows/attention-watch';
import type { AttentionQueueItem } from '@archon/workflows/attention-queue';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { eligibleDueContinuations } from '@archon/core/workflows/continuation-eligibility';
import { wakeDueWorkflowContinuations } from '@archon/core/workflows/continuation-resume';
import { WorkflowSourceIntegrityError } from '@archon/workflows/run-source';
import { withRunLiveOwner } from '@archon/core/services/run-live-owner';
import { recordWakePass } from '@archon/core/workflows/wake-last-pass';
import {
  createInMemoryWorkflowHostStore,
  createScratchWorkflowStore,
} from '../test-support/workflow-store';
import { stateCommand } from './state';
import { workflowAttentionCommand } from './workflow-attention';
import { workflowNoticeCommand } from './workflow-notice';
import { emitWorkflowNotice, WORKFLOW_NOTICE_LIMITS } from '@archon/workflows/workflow-notice';
import * as workflowCommands from './workflow';
import { operatorOperationCommand } from './operator-operations';
import { unknownProjectMessage } from '@archon/core/services/project-reference';
import { commandHostOf } from '../utils/command-host';

const track = trackTempRoots();
const scopeSpy = spyOn(chatScope, 'readChatProjectScope');
const priorEnv = { ...process.env };
afterEach(() => {
  process.env = { ...priorEnv };
  scopeSpy.mockReturnValue(undefined);
});

async function createHost(): Promise<WorkflowHost> {
  const records = createInMemoryWorkflowHostStore();
  const store = await createScratchWorkflowStore(track, records);
  const deps = {
    store,
    providers: providerRegistry,
    loadConfig,
    getAgentProvider: (): never => {
      throw new Error('No provider');
    },
  };
  const unused = async (): Promise<never> => {
    throw new Error('Unused');
  };
  return {
    deps,
    records,
    engine: new InProcessWorkflowEngine(deps, {
      branchOf: attentionQueueSource(store, records.isolation).branchOf,
    }),
    operations: createWorkflowOperations({
      getUserRole: async () => undefined,
      store,
      hostStore: records,
      requestDetachedRunStop: unused,
      isRunOwnedByThisProcess: () => false,
      probeRunOwner: async () => 'absent',
      reclaimRunWorktree: unused,
      reclaimContainerEnv: unused,
    }),
  };
}

/** The JSON document a command writes to stdout, and its exit code. */
async function captured(command: () => Promise<number>): Promise<{ code: number; json: unknown }> {
  const chunks: string[] = [];
  const write = spyOn(process.stdout, 'write').mockImplementation(((
    chunk: string,
    done?: (error?: Error | null) => void
  ) => {
    chunks.push(chunk);
    done?.();
    return true;
  }) as typeof process.stdout.write);
  try {
    const code = await answered(command());
    // The test logger shares stdout; the command's own output is its last document.
    return { code, json: JSON.parse(chunks.at(-1) ?? '') };
  } finally {
    write.mockRestore();
  }
}

test('the queue scopes by project the way archon state names it, across a rename', async () => {
  const root = track(mkdtempSync(join(tmpdir(), 'attention-cli-')));
  process.env.ARCHON_HOME = join(root, 'home');
  const directory = (name: string): string => {
    mkdirSync(join(root, name));
    return realpathSync(join(root, name));
  };
  const registeredDir = directory('alpha');
  const scratchDir = directory('scratch');
  const host = await createHost();
  const { store } = host.deps;
  // Registered under its new name; the run paused before the rename keeps the old key.
  const codebase = await host.records.codebases.createCodebase({
    name: 'beta',
    default_cwd: registeredDir,
    kind: 'folder',
  });
  const rootFor = (name: string | null, cwd: string): string =>
    getProjectStoragePaths(
      resolveProjectStorageKey(
        name === null ? null : { name, kind: 'folder', default_cwd: cwd, storage_key: null },
        cwd
      )
    ).root;
  const pause = async (
    codebaseId: string | undefined,
    outputRoot: string,
    labels: Record<string, string>
  ): Promise<string> => {
    const run = await store.createWorkflowRun({
      workflow_name: 'ci',
      user_message: '',
      ...(codebaseId ? { codebase_id: codebaseId } : {}),
    });
    await store.claimPendingWorkflowRun(run.id);
    await store.updateWorkflowRun(run.id, { output_root: outputRoot });
    await store.pauseWorkflowRunForWait(
      run.id,
      {
        owner: 'node',
        nodeId: 'ask',
        kind: 'attention',
        waitingSince: new Date().toISOString(),
        message: 'CI is red. Retry?',
        pauseId: `pause-${run.id}`,
        form: 'approval',
        labels,
      },
      { kind: 'started', stepName: 'ask' }
    );
    return run.id;
  };
  const current = await pause(codebase.id, rootFor('beta', registeredDir), { ci: 'other' });
  const renamed = await pause(codebase.id, rootFor('alpha', registeredDir), { ci: 'pr' });
  const unregistered = await pause(undefined, rootFor(null, scratchDir), { ci: 'other' });

  const list = async (
    cwd: string,
    opts: Partial<Parameters<typeof workflowAttentionCommand>[3]> = {}
  ): Promise<AttentionQueueItem[]> => {
    const { code, json } = await captured(() =>
      workflowAttentionCommand(host, cwd, undefined, { json: true, labels: [], ...opts })
    );
    expect(code).toBe(0);
    return (json as { items: AttentionQueueItem[] }).items;
  };
  const stateKey = async (cwd: string): Promise<string> => {
    const output: unknown[] = [];
    expect(
      await stateCommand(
        commandHostOf(host),
        'get',
        ['probe/doc'],
        { cwd },
        { env: {}, write: async value => void output.push(value) }
      )
    ).toBe(0);
    return (output[0] as { scope: { key: string } }).scope.key;
  };

  const registered = await list(registeredDir);
  expect(registered.map(item => heldRunOf(item)?.id).sort()).toEqual([current, renamed].sort());
  expect(registered.find(item => heldRunOf(item)?.id === current)?.project).toEqual({
    key: await stateKey(registeredDir),
    codebaseId: codebase.id,
    name: 'beta',
  });
  expect(registered.find(item => heldRunOf(item)?.id === renamed)?.project).toEqual({
    key: '_folder/alpha',
    codebaseId: codebase.id,
    name: 'beta',
  });
  expect(
    (await list(scratchDir, { project: 'beta' })).map(item => heldRunOf(item)?.id).sort()
  ).toEqual([current, renamed].sort());

  // A directory in no registered project reads the whole install, its own run included.
  const scratch = await list(scratchDir);
  expect(scratch.map(item => heldRunOf(item)?.id).sort()).toEqual(
    [current, renamed, unregistered].sort()
  );
  const scratchKey = await stateKey(scratchDir);
  expect(scratch.find(item => heldRunOf(item)?.id === unregistered)?.project).toEqual({
    key: scratchKey,
    codebaseId: null,
    name: scratchKey.slice(scratchKey.lastIndexOf('/') + 1),
  });
  // Its key names no codebase, so `--project` refuses it as it refuses a typo; the run is
  // reached from its directory, above, and with `--all`, below.
  expect(
    await captured(() =>
      workflowAttentionCommand(host, registeredDir, undefined, {
        json: true,
        labels: [],
        project: scratchKey,
      })
    )
  ).toEqual({
    code: 2,
    json: {
      ok: false,
      action: 'attention',
      refusal: {
        code: 'unknown_project',
        message: unknownProjectMessage(scratchKey),
      },
    },
  });

  expect(
    (await list(registeredDir, { all: true })).map(item => heldRunOf(item)?.id).sort()
  ).toEqual([current, renamed, unregistered].sort());
  expect(
    (await list(registeredDir, { all: true, labels: ['ci=other'] }))
      .map(item => heldRunOf(item)?.id)
      .sort()
  ).toEqual([current, unregistered].sort());

  // A relabel after the wait opened: the open count shows it, the count by events does not.
  await store.labelAttentionWait(unregistered, {
    pauseId: `pause-${unregistered}`,
    set: { class: 'ci-other' },
    unset: ['ci'],
    via: 'cli',
  });

  const counts = await captured(() =>
    workflowAttentionCommand(host, registeredDir, undefined, {
      json: true,
      all: true,
      labels: [],
      countBy: 'label:ci',
    })
  );
  expect(counts.json).toMatchObject({
    counts: {
      by: 'label',
      key: 'ci',
      counts: [
        { value: null, count: 1 },
        { value: 'other', count: 1 },
        { value: 'pr', count: 1 },
      ],
    },
  });

  // From events: the labels each wait opened with, so the later relabel does not show.
  const started = await captured(() =>
    workflowAttentionCommand(host, registeredDir, undefined, {
      json: true,
      all: true,
      labels: [],
      countBy: 'label:ci',
      since: '40m',
    })
  );
  expect(started.json).toMatchObject({
    counts: {
      counts: [
        { value: 'other', count: 2 },
        { value: 'pr', count: 1 },
      ],
    },
  });
  for (const opts of [{ since: '1h' }, { countBy: 'project', since: 'soon' }]) {
    const refused = await captured(() =>
      workflowAttentionCommand(host, registeredDir, undefined, { json: true, labels: [], ...opts })
    );
    expect(refused).toMatchObject({ code: 1, json: { ok: false } });
  }

  const one = await captured(() =>
    workflowAttentionCommand(host, scratchDir, unregistered, { json: true, labels: [] })
  );
  expect(one.json).toMatchObject({
    ok: true,
    runId: unregistered,
    item: { run: { id: unregistered }, revision: 2, labels: { class: 'ci-other' } },
  });

  const missing = crypto.randomUUID();
  expect(
    await captured(() =>
      workflowAttentionCommand(host, scratchDir, missing, { json: true, labels: [] })
    )
  ).toEqual({
    code: 2,
    json: {
      ok: false,
      runId: missing,
      action: 'attention',
      refusal: { code: 'unknown_run', message: `Workflow run not found: ${missing}` },
    },
  });

  const conflicting = await captured(() =>
    workflowAttentionCommand(host, scratchDir, undefined, {
      json: true,
      project: 'beta',
      all: true,
      labels: [],
    })
  );
  expect(conflicting).toMatchObject({ code: 1, json: { ok: false } });

  // A short run id resolves from a project subdirectory, as it does for `resume`.
  const subdir = join(registeredDir, 'src');
  mkdirSync(subdir);
  const prefix = current.slice(0, 8);
  const byPrefix = await captured(() =>
    workflowAttentionCommand(host, subdir, prefix, { json: true, labels: [] })
  );
  expect(byPrefix).toMatchObject({ code: 0, json: { ok: true, runId: current } });
});

// Inside the per-test budget with room to spare: a slow stream fails here with what it saw, and
// its command is stopped before afterEach removes the store tree under it.
const STREAM_DEADLINE_MS = DEFAULT_TEST_TIMEOUT_MS - 5_000;

/**
 * Runs a long-running command with stdout fed to `stream.write`. Once the stream has started it
 * runs `act`; once it is done it sends SIGTERM. Whether that succeeds, throws or misses the
 * deadline, the command is stopped and awaited and stdout restored before this returns, so
 * nothing the test started outlives it.
 */
async function driveStream(
  command: () => Promise<number>,
  stream: {
    write: (chunk: string) => void;
    started: () => boolean;
    done: () => boolean;
    shown: () => string;
  },
  act?: () => Promise<unknown>
): Promise<number> {
  const write = spyOn(process.stdout, 'write').mockImplementation(((
    chunk: string,
    done?: (error?: Error | null) => void
  ) => {
    stream.write(String(chunk));
    done?.();
    return true;
  }) as typeof process.stdout.write);
  let settled = false;
  const outcome = command()
    .then(
      code => ({ code }),
      (error: unknown) => ({ error })
    )
    .finally(() => {
      settled = true;
    });
  const deadline = Date.now() + STREAM_DEADLINE_MS;
  const until = async (holds: () => boolean): Promise<void> => {
    while (!holds() && !settled) {
      if (Date.now() > deadline) throw new Error(`stream never satisfied: ${stream.shown()}`);
      await Bun.sleep(5);
    }
  };
  let failure: { error: unknown } | undefined;
  try {
    if (act) {
      await until(stream.started);
      await act();
    }
    await until(stream.done);
  } catch (error) {
    failure = { error };
  }
  const signalled = !settled;
  if (signalled) process.emit('SIGTERM');
  const result = await outcome;
  write.mockRestore();
  if ('error' in result) throw result.error;
  if (failure) throw failure.error;
  // A watch runs until it is signalled; ending on its own means it stopped watching.
  expect(signalled).toBe(true);
  return result.code;
}

/** The JSON lines a long-running command writes until `stopWhen` holds. */
async function streamed(
  command: () => Promise<number>,
  stopWhen: (lines: Record<string, unknown>[]) => boolean,
  act?: () => Promise<unknown>
): Promise<{ code: number; lines: Record<string, unknown>[] }> {
  const lines: Record<string, unknown>[] = [];
  const write = (chunk: string): void => {
    for (const text of chunk.split('\n')) {
      if (text === '') continue;
      const line = JSON.parse(text) as Record<string, unknown>;
      // The test logger shares stdout; stream lines are the ones with a type.
      if (typeof line.type === 'string') lines.push(line);
    }
  };
  const code = await driveStream(
    command,
    {
      write,
      started: () => lines.length > 0,
      done: () => stopWhen(lines),
      shown: () => JSON.stringify(lines),
    },
    act
  );
  return { code, lines };
}

test('watch writes only open items in the label filter and failed runs', async () => {
  const root = track(mkdtempSync(join(tmpdir(), 'attention-quiet-watch-cli-')));
  process.env.ARCHON_HOME = join(root, 'home');
  const host = await createHost();
  const { store } = host.deps;
  mkdirSync(join(root, 'alpha'));
  const dir = realpathSync(join(root, 'alpha'));
  const running = async (): Promise<string> => {
    const run = await store.createWorkflowRun({ workflow_name: 'ci', user_message: '' });
    await store.claimPendingWorkflowRun(run.id);
    await store.updateWorkflowRun(run.id, {
      output_root: getProjectStoragePaths(resolveProjectStorageKey(null, dir)).root,
    });
    return run.id;
  };
  const recommendation = { option: 'merge', why: 'Review is ready.' };
  const paused = async (merge: string): Promise<string> => {
    const id = await running();
    await store.pauseWorkflowRunForWait(
      id,
      {
        owner: 'node',
        nodeId: 'ask',
        kind: 'attention',
        waitingSince: new Date().toISOString(),
        message: 'Merge it?',
        pauseId: `pause-${id}`,
        form: 'select',
        options: [{ id: 'merge' }, { id: 'hold' }],
        recommendation,
        labels: { merge },
      },
      { kind: 'started', stepName: 'ask' }
    );
    return id;
  };
  const asked = await paused('pr');
  await paused('other');
  const completing = await running();
  const failing = await running();

  const { code, lines } = await streamed(
    () =>
      workflowAttentionCommand(host, dir, undefined, {
        json: true,
        labels: ['merge=pr'],
        watch: true,
      }),
    seen => seen.some(line => line.type === 'terminal'),
    // The snapshot is out, so the stream follows the feed: end one run well, one badly.
    async () => {
      await store.completeWorkflowRun(completing, { duration_ms: 1 });
      await store.failWorkflowRun(failing, 'boom');
    }
  );
  expect(code).toBe(0);
  expect(lines).toMatchObject([
    { type: 'attention', item: { run: { id: asked }, recommendation, labels: { merge: 'pr' } } },
    { type: 'terminal', runId: failing, status: 'failed' },
  ]);
  expect(lines).toHaveLength(2);

  // The protocol flags belong to the watch, and a replay cursor to the protocol.
  for (const opts of [{ protocol: true }, { watch: true, after: 'x' }]) {
    const refused = await captured(() =>
      workflowAttentionCommand(host, dir, undefined, { json: true, labels: [], ...opts })
    );
    expect(refused).toMatchObject({ code: 1, json: { ok: false } });
  }
});

test('--recommended answers as the declared answerer, and the notices watch says what each line needs', async () => {
  const root = track(mkdtempSync(join(tmpdir(), 'attention-recommended-cli-')));
  process.env.ARCHON_HOME = join(root, 'home');
  const host = await createHost();
  const { store } = host.deps;
  mkdirSync(join(root, 'alpha'));
  const dir = realpathSync(join(root, 'alpha'));
  const running = async (): Promise<string> => {
    const run = await store.createWorkflowRun({ workflow_name: 'ci', user_message: '' });
    await store.claimPendingWorkflowRun(run.id);
    await store.updateWorkflowRun(run.id, {
      output_root: getProjectStoragePaths(resolveProjectStorageKey(null, dir)).root,
    });
    return run.id;
  };
  const paused = async (recommended: boolean): Promise<string> => {
    const id = await running();
    await store.pauseWorkflowRunForWait(
      id,
      {
        owner: 'node',
        nodeId: 'ask',
        kind: 'attention',
        waitingSince: new Date().toISOString(),
        message: 'Merge it?',
        pauseId: `pause-${id}`,
        form: 'select',
        options: [{ id: 'merge' }, { id: 'hold' }],
        ...(recommended ? { recommendation: { option: 'merge', why: 'Review is ready.' } } : {}),
        labels: { merge: 'pr' },
      },
      { kind: 'started', stepName: 'ask' }
    );
    return id;
  };
  // `answer --ref <id>:<occurrence> [--choose ...] --recommended --text Agreed. --as triage-agent --json`.
  const answer = (
    id: string,
    occurrence: string | null = `pause-${id}`,
    choose: string[] = []
  ): Promise<number> =>
    operatorOperationCommand(
      host,
      'attentionAnswer',
      {
        ref: occurrence === null ? id : `${id}:${occurrence}`,
        recommended: true,
        ...(choose.length > 0 ? { choose } : {}),
        text: 'Agreed.',
        as: 'triage-agent',
      },
      true,
      process.env
    );

  const unadvised = await paused(false);
  const refused = await captured(() => answer(unadvised));
  expect(refused).toMatchObject({
    code: 2,
    json: {
      ok: false,
      refusal: {
        code: 'answer_invalid',
        message: `Run ${unadvised}'s attention wait has no recommendation to accept. Choose one of its options.`,
      },
    },
  });
  await store.cancelWorkflowRun(unadvised);

  // Accepting a recommendation names the pause it was read on by its ref, and takes no decision.
  const accepted = await paused(true);
  for (const refused of [
    () => answer(accepted, null),
    () => answer(accepted, 'an-earlier-pause'),
    () => answer(accepted, `pause-${accepted}`, ['hold']),
  ])
    expect(await captured(refused)).toMatchObject({ code: 2, json: { ok: false } });
  expect((await captured(() => answer(accepted, 'an-earlier-pause'))).json).toMatchObject({
    refusal: { code: 'item_moved', movedTo: `${accepted}:pause-${accepted}` },
  });
  expect(
    (await store.listWorkflowEvents(accepted)).some(event => event.event_type === 'wait_answered')
  ).toBe(false);
  expect(await captured(() => answer(accepted))).toMatchObject({
    code: 0,
    json: { ok: true, answered: 'run', runId: accepted },
  });
  const answerEvent = async (id: string): Promise<unknown> =>
    (await store.listWorkflowEvents(id)).find(event => event.event_type === 'wait_answered')?.data;
  expect(await answerEvent(accepted)).toMatchObject({ by: { declared: 'triage-agent' } });
  expect(await answerEvent(accepted)).not.toHaveProperty('fromRun');

  // Inside a node the answer also records the node's run, from the engine's environment.
  const answering = await running();
  const fromNode = await paused(true);
  process.env.WORKFLOW_ID = answering;
  process.env.ARCHON_NODE_EXECUTION = JSON.stringify({ runId: answering, path: 'triage.decide' });
  expect(await captured(() => answer(fromNode))).toMatchObject({ code: 0, json: { ok: true } });
  process.env.WORKFLOW_ID = '';
  process.env.ARCHON_NODE_EXECUTION = '';
  expect(await answerEvent(fromNode)).toMatchObject({
    by: { declared: 'triage-agent' },
    fromRun: { runId: answering, nodePath: 'triage.decide' },
  });
  await store.cancelWorkflowRun(fromNode);
  await store.cancelWorkflowRun(answering);

  // The stream shares stdout with the command, so the answer under watch skips the CLI.
  const asked = await paused(true);
  const completing = await running();
  const { code, lines } = await streamed(
    () =>
      workflowAttentionCommand(host, dir, undefined, {
        json: true,
        labels: [],
        watch: true,
        notices: true,
      }),
    seen => seen.some(line => line.type === 'terminal'),
    async () => {
      await host.operations.answerWorkflow(
        asked,
        { choose: ['hold'] },
        { kind: 'operator', declared: 'triage-agent' },
        { via: 'cli' }
      );
      await store.completeWorkflowRun(completing, { duration_ms: 1 });
    }
  );
  expect(code).toBe(0);
  expect(lines).toMatchObject([
    { type: 'attention', needs: 'answer', item: { run: { id: asked } } },
    {
      type: 'resolved',
      needs: 'nothing',
      runId: asked,
      reason: 'answered',
      answeredVia: 'cli',
      answeredBy: { declared: 'triage-agent' },
    },
    { type: 'terminal', needs: 'nothing', runId: completing, status: 'completed' },
  ]);
  expect(lines).toHaveLength(3);

  const counted = await captured(() =>
    workflowAttentionCommand(host, dir, undefined, {
      json: true,
      labels: [],
      countBy: 'label:merge',
      since: '40m',
    })
  );
  expect(counted.json).toMatchObject({
    counts: {
      counts: [{ value: 'pr', count: 4, recommendations: { asked: 3, answered: 3, followed: 2 } }],
    },
  });
});

test('watch streams the queue by project, refuses a run id or a stray cursor, and exits 4 on a foreign cursor', async () => {
  const root = track(mkdtempSync(join(tmpdir(), 'attention-watch-cli-')));
  process.env.ARCHON_HOME = join(root, 'home');
  const host = await createHost();
  const { store } = host.deps;
  const projectDir = (name: string): string => {
    mkdirSync(join(root, name));
    return realpathSync(join(root, name));
  };
  const pausedIn = async (dir: string): Promise<string> => {
    const run = await store.createWorkflowRun({ workflow_name: 'ci', user_message: '' });
    await store.claimPendingWorkflowRun(run.id);
    await store.updateWorkflowRun(run.id, {
      output_root: getProjectStoragePaths(resolveProjectStorageKey(null, dir)).root,
    });
    await store.pauseWorkflowRunForWait(
      run.id,
      {
        owner: 'node',
        nodeId: 'ask',
        kind: 'attention',
        waitingSince: new Date().toISOString(),
        message: 'Retry?',
        pauseId: `pause-${run.id}`,
        form: 'approval',
      },
      { kind: 'started', stepName: 'ask' }
    );
    return run.id;
  };
  const alphaDir = projectDir('alpha');
  const alpha = await pausedIn(alphaDir);
  const betaDir = projectDir('beta');
  const beta = await pausedIn(betaDir);
  const watch = (opts: Partial<Parameters<typeof workflowAttentionCommand>[3]> = {}) =>
    streamed(
      () =>
        workflowAttentionCommand(host, alphaDir, undefined, {
          json: true,
          labels: [],
          watch: true,
          protocol: true,
          ...opts,
        }),
      lines => lines.some(line => line.type === 'ready')
    );
  const runsOf = (lines: Record<string, unknown>[]): unknown[] =>
    lines.flatMap(line =>
      line.type === 'attention'
        ? [[heldRunOf(line.item as AttentionQueueItem)?.id, line.project]]
        : []
    );
  const alphaKey = projectKeyForCodebase(null, alphaDir);
  const alphaProject = {
    key: alphaKey,
    codebaseId: null,
    name: alphaKey.slice(alphaKey.lastIndexOf('/') + 1),
  };
  const betaKey = projectKeyForCodebase(null, betaDir);
  const betaProject = {
    key: betaKey,
    codebaseId: null,
    name: betaKey.slice(betaKey.lastIndexOf('/') + 1),
  };

  const own = await watch();
  expect(own.code).toBe(0);
  expect(runsOf(own.lines)).toEqual(
    expect.arrayContaining([
      [alpha, alphaProject],
      [beta, betaProject],
    ])
  );
  // An unregistered directory's key names no codebase: `--project` refuses it, and `--all`
  // reaches its run.
  expect(
    await captured(() =>
      workflowAttentionCommand(host, alphaDir, undefined, {
        json: true,
        labels: [],
        watch: true,
        project: betaKey,
      })
    )
  ).toEqual({
    code: 2,
    json: {
      ok: false,
      action: 'attention',
      refusal: {
        code: 'unknown_project',
        message: unknownProjectMessage(betaKey),
      },
    },
  });
  expect(runsOf((await watch({ all: true })).lines)).toEqual(
    expect.arrayContaining([
      [alpha, alphaProject],
      [beta, betaProject],
    ])
  );

  // `--sort` and `--count-by` are refused before dispatch (`modeOf`); see cli.test.ts.
  const refused = await captured(() =>
    workflowAttentionCommand(host, alphaDir, undefined, { json: true, labels: [], after: 'x' })
  );
  expect(refused).toMatchObject({ code: 1, json: { ok: false } });
  expect(
    await captured(() =>
      workflowAttentionCommand(host, alphaDir, alpha, { json: true, labels: [], watch: true })
    )
  ).toMatchObject({ code: 1, json: { ok: false } });

  expect(
    await captured(() =>
      workflowAttentionCommand(host, alphaDir, undefined, {
        json: true,
        labels: [],
        watch: true,
        protocol: true,
        after: 'sql:1',
      })
    )
  ).toEqual({ code: 4, json: { type: 'error', error: 'cursor_invalid', needs: 'look' } });
});

test('a directory in no registered project reads the whole install and says so', async () => {
  const root = track(mkdtempSync(join(tmpdir(), 'attention-fallback-cli-')));
  process.env.ARCHON_HOME = join(root, 'home');
  const host = await createHost();
  const { store } = host.deps;
  const directory = (name: string): string => {
    mkdirSync(join(root, name));
    return realpathSync(join(root, name));
  };
  const register = async (name: string) =>
    await host.records.codebases.createCodebase({
      name,
      default_cwd: directory(name),
      kind: 'folder',
    });
  const busy = await register('busy');
  const idle = await register('idle');
  const scratch = directory('scratch');
  const run = await store.createWorkflowRun({
    workflow_name: 'ci',
    user_message: '',
    codebase_id: busy.id,
  });
  await store.claimPendingWorkflowRun(run.id);
  await store.pauseWorkflowRunForWait(
    run.id,
    {
      owner: 'node',
      nodeId: 'ask',
      kind: 'attention',
      waitingSince: new Date().toISOString(),
      message: 'Retry?',
      pauseId: `pause-${run.id}`,
      form: 'approval',
    },
    { kind: 'started', stepName: 'ask' }
  );
  const note = '(not a registered project — showing the whole install)';
  type ReadOptions = Partial<Parameters<typeof workflowAttentionCommand>[3]>;
  const read = (cwd: string, opts: ReadOptions) =>
    workflowAttentionCommand(host, cwd, undefined, { labels: [], ...opts });

  const reads: ReadOptions[] = [
    {},
    { countBy: 'project' },
    { countBy: 'project', since: '1h' },
    { notices: true, since: '1h' },
  ];
  for (const [cwd, opts, scopeFallback] of [
    [scratch, {}, true],
    [scratch, { all: true }, false],
    [scratch, { project: 'idle' }, false],
    [idle.default_cwd, {}, false],
  ] as const) {
    for (const shape of reads) {
      const { code, json } = await captured(() => read(cwd, { json: true, ...shape, ...opts }));
      expect(code).toBe(0);
      expect(json).toMatchObject({
        ok: true,
        scopeFallback,
        ...(scopeFallback ? { scope: { kind: 'all' } } : {}),
      });
      const log = spyOn(console, 'log').mockImplementation(() => undefined);
      try {
        expect(await read(cwd, { ...shape, ...opts })).toBe(0);
        expect(log.mock.calls.flat().includes(note)).toBe(scopeFallback);
      } finally {
        log.mockRestore();
      }
    }
  }
  const listed = await captured(() => read(scratch, { json: true }));
  expect(listed.json).toMatchObject({ items: [{ run: { id: run.id } }] });
  const own = await captured(() => read(idle.default_cwd, { json: true }));
  expect(own.json).toMatchObject({ scope: { project: { codebaseId: idle.id } }, items: [] });

  // stdout stays the stream, so the watch says it on stderr.
  const errors: string[] = [];
  const stderr = spyOn(process.stderr, 'write').mockImplementation(((
    chunk: string,
    done?: (error?: Error | null) => void
  ) => {
    errors.push(String(chunk));
    done?.();
    return true;
  }) as typeof process.stderr.write);
  try {
    const quiet = await streamed(
      () => read(scratch, { json: true, watch: true }),
      lines => lines.length > 0
    );
    expect(quiet.lines).toMatchObject([{ type: 'attention', item: { run: { id: run.id } } }]);
    expect(errors.join('')).toContain(`${note}\n`);
    errors.length = 0;
    const scoped = await streamed(
      () => read(idle.default_cwd, { json: true, watch: true, protocol: true }),
      lines => lines.some(line => line.type === 'ready')
    );
    expect(scoped.lines.some(line => line.type === 'attention')).toBe(false);
    expect(errors.join('')).not.toContain(note);
  } finally {
    stderr.mockRestore();
  }
});

/** The text a long-running command writes until `stopWhen` holds. */
async function streamedText(
  command: () => Promise<number>,
  stopWhen: (text: string) => boolean
): Promise<{ code: number; text: string }> {
  let text = '';
  const code = await driveStream(command, {
    write: chunk => {
      text += chunk;
    },
    started: () => text !== '',
    done: () => stopWhen(text),
    shown: () => text,
  });
  return { code, text };
}

test.each([true, false])(
  'watch forwards degradation and continues until a signal (json=%s)',
  async json => {
    const host = await createHost();
    const lines: AttentionStreamLine[] = [
      { type: 'ready', cursor: workflowEventCursor('fixture:0') },
      { type: 'degraded', reason: 'run_unreadable', cursor: workflowEventCursor('fixture:0') },
      {
        type: 'resumed',
        runId: 'healthy',
        project: null,
        workflow: 'wf',
        parentRunId: null,
        status: 'running',
        cursor: workflowEventCursor('fixture:2'),
      },
    ];
    let closed = false;
    const watch = spyOn(host.engine, 'watchAttention').mockImplementation(async listener => {
      for (const line of lines) await listener(line);
      return {
        close: async () => {
          closed = true;
        },
      };
    });
    const command = () =>
      workflowAttentionCommand(host, process.cwd(), undefined, {
        json,
        all: true,
        labels: [],
        watch: true,
        protocol: true,
      });
    try {
      if (json) {
        const result = await streamed(command, output =>
          output.some(line => line.type === 'resumed')
        );
        expect(result).toEqual({
          code: 0,
          lines: [
            { ...lines[0], needs: 'nothing' },
            { ...lines[1], needs: 'look' },
            { ...lines[2], needs: 'nothing' },
          ],
        });
      } else {
        // Only the last line names the run.
        const result = await streamedText(command, text => text.includes('healthy'));
        expect(result.code).toBe(0);
        expect(result.text).toContain('coverage may be incomplete');
      }
      expect(closed).toBe(true);
    } finally {
      watch.mockRestore();
    }
  }
);

test.each([
  { phase: 'startup', json: true, type: 'degraded' },
  { phase: 'tail', json: false, type: 'degraded' },
  { phase: 'tail', json: false, type: 'error' },
])('watch handles output failures (%s)', async ({ phase, json, type }) => {
  for (const code of ['ENOSPC', 'EPIPE', undefined]) {
    const host = await createHost();
    const failure = Object.assign(new Error('write failed'), { code });
    let rejected: unknown;
    let closed = false;
    let delivery = Promise.resolve();
    const watch = spyOn(host.engine, 'watchAttention').mockImplementation(async listener => {
      const deliver = async (): Promise<void> => {
        try {
          await listener(
            type === 'error'
              ? { type: 'error', error: 'cursor_invalid' }
              : {
                  type: 'degraded',
                  reason: 'run_unreadable',
                  cursor: workflowEventCursor('fixture:0'),
                }
          );
        } catch (error) {
          rejected = error;
        }
      };
      if (phase === 'startup') await deliver();
      else delivery = Bun.sleep(5).then(deliver);
      return {
        close: async () => {
          await delivery;
          closed = true;
        },
      };
    });
    const write = spyOn(
      type === 'error' ? process.stderr : process.stdout,
      'write'
    ).mockImplementation(((chunk: string, done?: (error?: Error | null) => void) => {
      done?.(
        String(chunk).includes(
          type === 'error'
            ? 'The stream cursor'
            : json
              ? '"type":"degraded"'
              : 'coverage may be incomplete'
        )
          ? failure
          : undefined
      );
      return true;
    }) as typeof process.stdout.write);
    try {
      const result = await workflowAttentionCommand(host, process.cwd(), undefined, {
        json,
        all: true,
        labels: [],
        watch: true,
        protocol: true,
      });
      expect(result).toBe(code === 'EPIPE' ? (type === 'error' ? 4 : 0) : 1);
      expect(rejected).toBe(code === 'EPIPE' ? undefined : failure);
      expect(closed).toBe(true);
    } finally {
      write.mockRestore();
      watch.mockRestore();
    }
  }
});

test.each(['beta', 'scratch'])(
  'selected chat scope governs every run query from %s',
  async cwdName => {
    const { workflowStatusCommand } = await import('./workflow-query');
    const root = track(mkdtempSync(join(tmpdir(), 'chat-query-scope-')));
    process.env.ARCHON_HOME = join(root, 'home');
    const host = await createHost();
    const projects = [];
    for (const name of ['alpha', 'beta']) {
      const dir = join(root, name);
      mkdirSync(dir);
      const project = await host.records.codebases.createCodebase({
        name,
        default_cwd: realpathSync(dir),
        kind: 'folder',
      });
      const run = await host.deps.store.createWorkflowRun({
        workflow_name: name,
        user_message: '',
        codebase_id: project.id,
      });
      await host.deps.store.claimPendingWorkflowRun(run.id);
      await host.deps.store.pauseWorkflowRunForWait(
        run.id,
        {
          owner: 'node',
          nodeId: 'ask',
          kind: 'attention',
          waitingSince: new Date().toISOString(),
          message: 'Continue?',
          pauseId: `pause-${name}`,
          form: 'approval',
        },
        { kind: 'started', stepName: 'ask' }
      );
      const failed = await host.deps.store.createWorkflowRun({
        workflow_name: name,
        user_message: '',
        codebase_id: project.id,
      });
      await host.deps.store.claimPendingWorkflowRun(failed.id);
      await host.deps.store.failWorkflowRun(failed.id, 'test failure');
      projects.push({ project, run, failed });
    }
    const [alpha, beta] = projects;
    const scratch = join(root, 'scratch');
    mkdirSync(scratch);
    scopeSpy.mockReturnValue(alpha.project.id);
    const cwd = cwdName === 'beta' ? beta.project.default_cwd : realpathSync(scratch);
    const status = await captured(async () => {
      await workflowStatusCommand(host, cwd, { json: true });
      return 0;
    });
    expect(status.json).toMatchObject({
      project: { id: alpha.project.id },
      runs: [{ id: alpha.run.id }],
    });
    for (const project of [
      undefined,
      alpha.project.id,
      alpha.project.name,
      projectKeyForCodebase(alpha.project, alpha.project.default_cwd),
    ]) {
      const result = await captured(() =>
        workflowAttentionCommand(host, cwd, undefined, {
          json: true,
          labels: [],
          project,
        })
      );
      expect(result).toMatchObject({ code: 0, json: { items: [{ run: { id: alpha.run.id } }] } });
    }
    const counts = await captured(() =>
      workflowAttentionCommand(host, cwd, undefined, {
        json: true,
        labels: [],
        countBy: 'project',
        project: projectKeyForCodebase(alpha.project, alpha.project.default_cwd),
      })
    );
    expect(counts).toMatchObject({
      code: 0,
      json: { counts: { counts: [{ count: 1, project: { codebaseId: alpha.project.id } }] } },
    });
    const watch = await streamed(
      () =>
        workflowAttentionCommand(host, cwd, undefined, {
          json: true,
          labels: [],
          watch: true,
          protocol: true,
          project: projectKeyForCodebase(alpha.project, alpha.project.default_cwd),
        }),
      lines => lines.some(line => line.type === 'ready')
    );
    expect(watch.lines.filter(line => line.type === 'attention')).toMatchObject([
      { item: { run: { id: alpha.run.id } } },
    ]);
    await expect(workflowStatusCommand(host, cwd, { all: true })).rejects.toThrow('--all');
    for (const mode of [{}, { countBy: 'project' }, { watch: true }]) {
      for (const selection of [
        { all: true },
        { project: beta.project.id },
        { project: beta.project.name },
        { project: projectKeyForCodebase(beta.project, beta.project.default_cwd) },
      ]) {
        const refused = await captured(() =>
          workflowAttentionCommand(host, cwd, undefined, {
            json: true,
            labels: [],
            ...mode,
            ...selection,
          })
        );
        expect(refused).toMatchObject({ code: 1, json: { ok: false } });
      }
    }
  }
);

test.each(['', 'missing-project'])(
  'invalid selected chat scope %j refuses every run query',
  async scope => {
    const { workflowStatusCommand } = await import('./workflow-query');
    const host = await createHost();
    scopeSpy.mockReturnValue(scope);
    await expect(workflowStatusCommand(host, process.cwd())).rejects.toThrow('registered project');
    const queries = [
      ...[{}, { countBy: 'project' }, { watch: true }].map(
        mode => () =>
          workflowAttentionCommand(host, process.cwd(), undefined, {
            json: true,
            labels: [],
            ...mode,
          })
      ),
    ];
    for (const query of queries) {
      const result = await captured(query);
      expect(result).toMatchObject({ code: 1, json: { ok: false } });
      expect((result.json as { error: string }).error).toContain('registered project');
    }
  }
);

test.each([true, false].flatMap(all => [undefined, 'project'].map(countBy => ({ all, countBy }))))(
  'mixed attention batches retain reports (all: $all, countBy: $countBy)',
  async ({ all, countBy }) => {
    const root = track(mkdtempSync(join(tmpdir(), 'attention-degraded-')));
    process.env.ARCHON_HOME = join(root, 'home');
    const host = await createHost();
    const project = await host.records.codebases.createCodebase({
      name: 'alpha',
      default_cwd: root,
    });
    const store = host.deps.store;
    const run = await store.createWorkflowRun({
      workflow_name: 'valid',
      user_message: '',
      codebase_id: project.id,
    });
    await store.claimPendingWorkflowRun(run.id);
    await store.pauseWorkflowRunForWait(
      run.id,
      {
        owner: 'node',
        nodeId: 'ask',
        kind: 'attention',
        waitingSince: new Date().toISOString(),
        message: 'Readable question',
      },
      { kind: 'started', stepName: 'ask' }
    );
    const rows = await store.listAttentionQueueRows();
    const degraded = ['bad-a', 'bad-b'].map(runId => ({
      type: 'degraded' as const,
      reason: 'run_unreadable' as const,
      runId,
    }));
    store.listAttentionQueueRows = async () => [...degraded, ...rows];
    const warnings = all ? degraded : degraded.map(({ type, reason }) => ({ type, reason }));
    for (const labels of [[], ['missing=yes']]) {
      const result = await captured(() =>
        workflowAttentionCommand(host, root, undefined, {
          all,
          project: all ? undefined : project.id,
          labels,
          countBy,
          json: true,
        })
      );
      expect(result.code).toBe(0);
      expect(result.json).toMatchObject({ ok: true, degraded: warnings });
      if (countBy === undefined)
        expect(result.json).toMatchObject({
          items: labels.length
            ? []
            : [expect.objectContaining({ run: expect.objectContaining({ id: run.id }) })],
        });
      else
        expect(result.json).toMatchObject({
          counts: { counts: labels.length ? [] : [expect.objectContaining({ count: 1 })] },
        });
    }
    const lines: string[] = [];
    const log = spyOn(console, 'log').mockImplementation((line: string) => {
      lines.push(line);
    });
    try {
      expect(
        await workflowAttentionCommand(host, root, undefined, {
          all,
          project: all ? undefined : project.id,
          labels: ['missing=yes'],
          countBy,
        })
      ).toBe(0);
      const text = lines.join('\n');
      expect(text.match(/Attention coverage incomplete/g)).toHaveLength(2);
      expect(text).not.toContain('Nothing needs attention');
      expect(text.includes('bad-a')).toBe(all);
      expect(text.includes('bad-b')).toBe(all);
    } finally {
      log.mockRestore();
    }
  }
);

test('a notice is recorded only from a node of a running run, reaches the notices watch and the window list, and is bounded', async () => {
  const root = track(mkdtempSync(join(tmpdir(), 'attention-notice-cli-')));
  process.env.ARCHON_HOME = join(root, 'home');
  const host = await createHost();
  const { store } = host.deps;
  mkdirSync(join(root, 'alpha'));
  const dir = realpathSync(join(root, 'alpha'));
  const running = async (): Promise<string> => {
    const run = await store.createWorkflowRun({ workflow_name: 'merge-queue', user_message: '' });
    await store.claimPendingWorkflowRun(run.id);
    await store.updateWorkflowRun(run.id, {
      output_root: getProjectStoragePaths(resolveProjectStorageKey(null, dir)).root,
    });
    return run.id;
  };
  const node = (runId: string, as = runId): NodeJS.ProcessEnv => ({
    WORKFLOW_ID: runId,
    ARCHON_NODE_EXECUTION: JSON.stringify({ runId: as, path: 'merge' }),
  });
  const notice = (
    env: NodeJS.ProcessEnv,
    text = 'Merged pull request 7',
    labels = ['kind=merged']
  ): Promise<{ code: number; json: unknown }> =>
    captured(() => workflowNoticeCommand(commandHostOf(host), text, labels, true, env));
  // The open ask is the snapshot: once it is written the watch follows the feed and `emit` runs.
  const watch = (level: { notices?: boolean }, emit: () => Promise<unknown>, done: string) =>
    streamed(
      () =>
        workflowAttentionCommand(host, dir, undefined, {
          json: true,
          labels: ['kind=merged'],
          watch: true,
          ...level,
        }),
      seen => seen.some(line => line.type === done),
      emit
    );

  const run = await running();
  const other = await running();
  const asking = await running();
  await store.pauseWorkflowRunForWait(
    asking,
    {
      owner: 'node',
      nodeId: 'ask',
      kind: 'attention',
      waitingSince: new Date().toISOString(),
      message: 'Merge it?',
      pauseId: `pause-${asking}`,
      form: 'approval',
      labels: { kind: 'merged' },
    },
    { kind: 'started', stepName: 'ask' }
  );
  // Outside a run, as another run's node, and for a run this store does not know.
  for (const env of [{}, node(run, other), node('00000000-0000-4000-8000-000000000001')])
    expect(await notice(env)).toMatchObject({ code: 1, json: { ok: false, action: 'notice' } });
  expect(await notice(node(run), 'two\nlines')).toMatchObject({
    code: 2,
    json: {
      ok: false,
      action: 'notice',
      refusal: { code: 'invalid', message: 'A notice is one line' },
    },
  });
  expect(await store.listWorkflowNoticeRows()).toEqual([]);

  // The notices watch receives it as a line that asks nothing; a filtered-out label does not.
  // The stream shares stdout with the command, so the emits under watch skip the CLI.
  const say = (text: string, labels: Record<string, string>): Promise<unknown> =>
    emitWorkflowNotice(store, { runId: run, node: 'merge', text, labels });
  const failing = await running();
  const noticed = await watch(
    { notices: true },
    async () => {
      await say('Returned pull request 9', { kind: 'returned' });
      await say('Merged pull request 7', { kind: 'merged', pr: '7' });
      await store.failWorkflowRun(failing, 'boom');
    },
    'terminal'
  );
  expect(noticed.lines).toMatchObject([
    { type: 'attention', needs: 'answer' },
    {
      type: 'notice',
      needs: 'nothing',
      runId: run,
      workflow: 'merge-queue',
      node: 'merge',
      text: 'Merged pull request 7',
      labels: { kind: 'merged', pr: '7' },
    },
    { type: 'terminal', needs: 'look', runId: failing },
  ]);
  // The quiet watch does not: only the failure reaches it.
  const failingToo = await running();
  const quiet = await watch(
    {},
    async () => {
      await say('Merged pull request 8', { kind: 'merged' });
      await store.failWorkflowRun(failingToo, 'boom');
    },
    'terminal'
  );
  expect(quiet.lines.map(line => line.type)).toEqual(['attention', 'terminal']);

  // The window list and the count read the same rows, filtered and grouped by label.
  const window = (opts: object): Promise<{ code: number; json: unknown }> =>
    captured(() =>
      workflowAttentionCommand(host, dir, undefined, {
        json: true,
        labels: [],
        notices: true,
        since: '40m',
        ...opts,
      })
    );
  expect((await window({ labels: ['kind=merged'] })).json).toMatchObject({
    notices: [
      { text: 'Merged pull request 7', workflow: 'merge-queue', runId: run },
      { text: 'Merged pull request 8' },
    ],
  });
  expect((await window({ countBy: 'label:kind' })).json).toMatchObject({
    counts: {
      by: 'label',
      key: 'kind',
      counts: [
        { value: 'merged', count: 2 },
        { value: 'returned', count: 1 },
      ],
    },
  });

  // The list of live runs says what each is about: the latest notice it emitted, or none.
  const status = await captured(async () => {
    await workflowCommands.workflowStatusCommand(host, dir, { json: true, all: true });
    return 0;
  });
  const live = (status.json as { runs: { id: string; notice: unknown }[] }).runs;
  expect(live.find(entry => entry.id === run)?.notice).toMatchObject({
    text: 'Merged pull request 8',
    labels: { kind: 'merged' },
    node: 'merge',
  });
  expect(live.find(entry => entry.id === other)?.notice).toBeNull();

  // A run past its ceiling is refused, and so is one that is no longer running.
  for (let emitted = 3; emitted < WORKFLOW_NOTICE_LIMITS.perRun; emitted++)
    expect((await notice(node(run))).code).toBe(0);
  expect(await notice(node(run))).toMatchObject({
    code: 2,
    json: { refusal: { code: 'run_limit' } },
  });
  expect(await store.listWorkflowNoticeRows()).toHaveLength(WORKFLOW_NOTICE_LIMITS.perRun);
  await store.completeWorkflowRun(other, { duration_ms: 1 });
  expect(await notice(node(other))).toMatchObject({
    code: 2,
    json: { refusal: { code: 'run_not_running' } },
  });
});

test.each([
  { runId: undefined, flags: { after: 'x' }, message: '--after needs --wait' },
  {
    runId: undefined,
    flags: { watch: true, notices: true, protocol: true },
    message: 'takes --notices or --protocol, not both',
  },
  { runId: 'run-1', flags: { all: true }, message: '<run-id> takes no --project, --all' },
  {
    runId: undefined,
    flags: { all: true, project: 'alpha' },
    message: 'Use project or all, not both',
  },
  {
    runId: undefined,
    flags: { sort: 'age', countBy: 'project' },
    message: 'Use sort or count-by, not both',
  },
  {
    runId: undefined,
    flags: { countBy: 'answerer' },
    message: "count-by 'answerer' counts answered waits from events and needs since",
  },
  {
    runId: undefined,
    flags: { all: true, notices: true, since: '1h', countBy: 'answerer' },
    message: 'A notice has no answerer to count by',
  },
  {
    runId: undefined,
    flags: { sort: 'bogus' },
    message: "sort must be 'age' or 'label:<key>', got 'bogus'",
  },
  {
    runId: undefined,
    flags: { countBy: 'bogus' },
    message: "count-by must be 'project', 'label:<key>' or 'answerer', got 'bogus'",
  },
  {
    runId: undefined,
    flags: { labels: ['nokv'] },
    message: "Expected a label as key=value, got 'nokv'",
  },
  {
    runId: 'run-1',
    flags: { notices: true, since: '1h' },
    message: '--notices --since takes no run id or --sort',
  },
  {
    runId: 'run-1',
    flags: { watch: true },
    message: '--watch takes no run id',
  },
  {
    runId: undefined,
    flags: { watch: true, protocol: true, after: '' },
    message: '--after needs a cursor from an earlier line',
  },
  {
    runId: undefined,
    flags: { watch: true, labels: ['nokv'] },
    message: "Expected a label as key=value, got 'nokv'",
  },
])('attention option errors are quiet: $message', async ({ runId, flags, message }) => {
  const host = await createHost();
  const log = spyOn(getLog(), 'error');
  const invoke = (json: boolean) =>
    workflowAttentionCommand(host, process.cwd(), runId, { labels: [], ...flags, json });
  try {
    const result = await captured(() => invoke(true));
    expect(result).toEqual({
      code: 1,
      json: {
        ok: false,
        ...(runId ? { runId } : {}),
        action: 'attention',
        error: expect.stringContaining(message),
      },
    });
    const error = (result.json as { error: string }).error;
    await expect(invoke(false)).rejects.toMatchObject({ message: error });
    expect(log).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
});

test('an attention read failure still carries the prefix and logs at error level', async () => {
  const host = await createHost();
  const error = new Error('injected store read failure');
  const read = spyOn(host.deps.store, 'listHolds').mockRejectedValue(error);
  const log = spyOn(getLog(), 'error').mockImplementation(() => {});
  try {
    await expect(
      workflowAttentionCommand(host, process.cwd(), undefined, { labels: [], all: true })
    ).rejects.toThrow('Failed to read the attention queue: injected store read failure');
    expect(log).toHaveBeenCalledWith(
      { err: error, runId: undefined },
      'cli.workflow_attention_failed'
    );
  } finally {
    read.mockRestore();
    log.mockRestore();
  }
});

for (const mode of [{ notices: true }, { countBy: 'project' }]) {
  test.each([false, true])(
    `invalid --since in ${JSON.stringify(mode)} is a quiet usage error (json=%s)`,
    async json => {
      const host = await createHost();
      const log = spyOn(getLog(), 'error');
      const invoke = () =>
        workflowAttentionCommand(host, process.cwd(), undefined, {
          labels: [],
          all: true,
          since: '40x',
          json,
          ...mode,
        });
      try {
        if (json) {
          expect(await captured(invoke)).toMatchObject({
            code: 1,
            json: { ok: false, error: expect.stringContaining('since must be a duration') },
          });
        } else {
          await expect(invoke()).rejects.toThrow(/^since must be a duration/);
        }
        expect(log).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
      }
    }
  );
}

test('runs paused on one provider limit list as one entry until they resume, beside a stalled run', async () => {
  const root = track(mkdtempSync(join(tmpdir(), 'attention-cli-')));
  process.env.ARCHON_HOME = join(root, 'home');
  const host = await createHost();
  const { store } = host.deps;
  const retryAt = (hours: number): string => new Date(Date.now() + hours * 3_600_000).toISOString();
  const pause = async (node: string, provider: string, resumeAt: string): Promise<string> => {
    const run = await store.createWorkflowRun({ workflow_name: 'deliver', user_message: '' });
    await store.claimPendingWorkflowRun(run.id);
    // The node's failure record names its bound provider; the wait itself stores none.
    await store.persistWorkflowEvent({
      workflow_run_id: run.id,
      event_type: 'node_failed',
      step_name: node,
      data: { provider, provider_failure: { class: 'quota_exhausted', evidence: 'limit' } },
    });
    await store.pauseWorkflowRunForWait(
      run.id,
      {
        owner: 'node',
        nodeId: node,
        kind: 'quota',
        pauseId: `limit-${run.id}`,
        waitingSince: new Date().toISOString(),
        resumeAt,
      },
      { kind: 'started', stepName: node }
    );
    return run.id;
  };
  const [firstAt, secondAt] = [retryAt(1), retryAt(2)];
  const first = await pause('implement', 'claude', firstAt);
  const second = await pause('review', 'claude', secondAt);
  const other = await pause('plan', 'codex', retryAt(3));
  const listed = async (): Promise<string> => {
    const lines: string[] = [];
    const log = spyOn(console, 'log').mockImplementation((line: string) => {
      lines.push(line);
    });
    try {
      expect(await workflowAttentionCommand(host, root, undefined, { all: true, labels: [] })).toBe(
        0
      );
    } finally {
      log.mockRestore();
    }
    return lines.join('\n');
  };

  const text = await listed();
  expect(text).toContain('2 item(s) need attention');
  expect(text.match(/claude usage or rate limit/g)).toHaveLength(1);
  expect(text).toContain('claude usage or rate limit, holding 2 runs');
  expect(text).toContain(`implement: tries again by itself at ${firstAt}`);
  expect(text).toContain(`review: tries again by itself at ${secondAt}`);
  for (const id of [first, second, other])
    expect(text).toContain(`archon workflow resume --run ${id}`);
  expect(text).toContain('codex usage or rate limit, holding 1 run');

  const stalled = await store.createWorkflowRun({ workflow_name: 'deliver', user_message: '' });
  await store.claimPendingWorkflowRun(stalled.id);
  await store.setToolCallAttention(stalled.id, 'stream', [
    {
      streamId: 'stream',
      nodeId: 'inspect',
      provider: 'codex',
      toolCallId: 'call-1',
      name: 'shell',
      startedAt: '2026-12-07T02:30:00.000Z',
      lastProgressAt: '2026-12-07T02:36:00.000Z',
      raisedAt: '2026-12-07T03:06:00.000Z',
      thresholdMs: 1_800_000,
    },
  ]);
  const withStall = await withRunLiveOwner(stalled.id, {}, listed);
  expect(withStall).toContain('3 item(s) need attention');
  expect(withStall).toContain(`archon workflow end-turn --run ${stalled.id}`);

  // A resumed run leaves its limit's entry. No process owns it in this fixture, so it is
  // listed again as running with its owner gone, which is a separate item.
  const heldLine = (id: string): string => `${id}  deliver  (no project)  paused`;
  await store.resumeWorkflowRun(first);
  const resumed = await listed();
  expect(resumed).toContain('claude usage or rate limit, holding 1 run');
  expect(resumed).not.toContain(heldLine(first));
  expect(resumed).toContain(heldLine(second));

  await store.resumeWorkflowRun(second);
  const bothResumed = await listed();
  expect(bothResumed).not.toContain('claude usage or rate limit');
  expect(bothResumed).toContain('codex usage or rate limit, holding 1 run');
});

test('due continuations no waker passes are one item in every scope, with the commands that start one, until they resume', async () => {
  const root = track(mkdtempSync(join(tmpdir(), 'attention-cli-')));
  process.env.ARCHON_HOME = join(root, 'home');
  const host = await createHost();
  const { store } = host.deps;
  const minutesAgo = (minutes: number): string =>
    new Date(Date.now() - minutes * 60_000).toISOString();
  const waiting = await store.createWorkflowRun({ workflow_name: 'deliver', user_message: '' });
  await store.claimPendingWorkflowRun(waiting.id);
  await store.pauseWorkflowRunForWait(
    waiting.id,
    {
      owner: 'node',
      nodeId: 'later',
      kind: 'time',
      pauseId: `time-${waiting.id}`,
      waitingSince: minutesAgo(40),
      resumeAt: minutesAgo(20),
    },
    { kind: 'started', stepName: 'later' }
  );
  // A failed run whose quota resume is due, as an older binary scheduled it.
  const quota = await store.createWorkflowRun({ workflow_name: 'review', user_message: '' });
  await store.claimPendingWorkflowRun(quota.id);
  await store.failWorkflowRun(quota.id, 'quota');
  await store.updateWorkflowRun(quota.id, {
    metadata: {
      scheduled_resume: {
        reason: 'quota',
        attempt: 1,
        maxAttempts: 3,
        resumeAt: minutesAgo(10),
        deadlineAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
    },
  });
  // The default scope is the working directory's project, which neither run is in.
  const listed = async (): Promise<string> => {
    const lines: string[] = [];
    const log = spyOn(console, 'log').mockImplementation((line: string) => {
      lines.push(line);
    });
    try {
      expect(await workflowAttentionCommand(host, root, undefined, { labels: [] })).toBe(0);
    } finally {
      log.mockRestore();
    }
    return lines.join('\n');
  };

  // No waker has recorded a pass on this home.
  const text = await listed();
  expect(text).toContain('no-waker  no waker  this install  no wake pass recorded');
  expect(text).toContain(`  ${waiting.id}  deliver  (no project)`);
  expect(text).toContain(`  ${quota.id}  review  (no project)`);
  expect(text).toContain(
    'archon workflow wake schedule install, archon serve, or archon workflow wake --watch'
  );
  const { json } = await captured(() =>
    workflowAttentionCommand(host, root, undefined, { labels: [], json: true })
  );
  const items = (json as { items: AttentionQueueItem[] }).items;
  expect(items).toEqual([
    expect.objectContaining({
      kind: 'no_waker',
      ref: 'no-waker',
      lastPass: null,
      wakeWith: [
        'archon workflow wake schedule install',
        'archon serve',
        'archon workflow wake --watch',
      ],
    }),
  ]);
  // Exactly the runs a wake pass would take, by its own rule.
  const pass = (await eligibleDueContinuations(store, new Date(), Number.MAX_SAFE_INTEGER)).map(
    run => run.id
  );
  expect(pass.sort()).toEqual([quota.id, waiting.id].sort());
  const item = items[0];
  expect(item?.kind === 'no_waker' && item.continuations.map(due => due.runId).sort()).toEqual(
    pass
  );

  // Once the runs move on, nothing is due, and the item leaves with no pass recorded.
  await store.resumeWorkflowRun(waiting.id);
  expect(await listed()).toContain(`  ${quota.id}  review`);
  await store.resumeWorkflowRun(quota.id);
  expect(await listed()).not.toContain('no waker');

  // A newly due run is listed again, until a one-shot wake records a pass: a cron may run it
  // again, so its record keeps the item away whatever its age.
  const later = await store.createWorkflowRun({ workflow_name: 'deliver', user_message: '' });
  await store.claimPendingWorkflowRun(later.id);
  await store.pauseWorkflowRunForWait(
    later.id,
    {
      owner: 'node',
      nodeId: 'later',
      kind: 'time',
      pauseId: `time-${later.id}`,
      waitingSince: minutesAgo(10),
      resumeAt: minutesAgo(5),
    },
    { kind: 'started', stepName: 'later' }
  );
  expect(await listed()).toContain(`  ${later.id}  deliver`);
  await recordWakePass('once', true, []);
  expect(await listed()).not.toContain('no waker');
});

test('a question shows its deadline, and past it waits for a waker without being answered by the read', async () => {
  const root = track(mkdtempSync(join(tmpdir(), 'attention-cli-')));
  process.env.ARCHON_HOME = join(root, 'home');
  const host = await createHost();
  const { store } = host.deps;
  const ask = async (occurrence: string, deadlineAt?: string): Promise<string> => {
    const { id } = await store.createWorkflowRun({ workflow_name: 'deliver', user_message: '' });
    await store.claimPendingWorkflowRun(id);
    await store.pauseWorkflowRunForWait(
      id,
      {
        owner: 'node',
        nodeId: 'ask',
        kind: 'attention',
        form: 'approval',
        message: 'Ship it?',
        pauseId: occurrence,
        waitingSince: new Date().toISOString(),
        ...(deadlineAt === undefined ? {} : { deadlineAt }),
      },
      { kind: 'started', stepName: 'ask' }
    );
    return id;
  };
  const read = async () => {
    const options = { labels: [], all: true };
    const lines: string[] = [];
    const log = spyOn(console, 'log').mockImplementation((line: string) => {
      lines.push(line);
    });
    try {
      expect(await workflowAttentionCommand(host, root, undefined, options)).toBe(0);
    } finally {
      log.mockRestore();
    }
    const { json } = await captured(() =>
      workflowAttentionCommand(host, root, undefined, { ...options, json: true })
    );
    return { text: lines.join('\n'), items: (json as { items: AttentionQueueItem[] }).items };
  };
  const ahead = new Date(Date.now() + 3_600_000).toISOString();
  await ask('timed', ahead);
  const open = await ask('open');
  const first = await read();
  expect(first.text.split('If nobody answers by')).toHaveLength(2);
  expect(first.text).toContain(`If nobody answers by ${ahead}, the run goes on as \`expired\`.`);
  const deadlines = first.items.map(item =>
    item.kind === 'ask' ? [item.run?.occurrence, item.deadline] : [item.kind]
  );
  expect(deadlines.sort()).toEqual([
    ['open', undefined],
    ['timed', ahead],
  ]);

  const overdue = await ask('overdue', new Date(Date.now() - 1000).toISOString());
  const waker = (await read()).items.find(item => item.kind === 'no_waker');
  expect(waker?.kind === 'no_waker' && waker.continuations.map(run => run.runId)).toEqual([
    overdue,
  ]);
  for (const id of [overdue, open])
    expect((await store.getWorkflowRun(id))?.metadata.wait).not.toHaveProperty('answer');
});

test('a due run the wake pass gave up on is not listed as waiting for a waker', async () => {
  const root = track(mkdtempSync(join(tmpdir(), 'attention-cli-')));
  process.env.ARCHON_HOME = join(root, 'home');
  const host = await createHost();
  const { store } = host.deps;
  const timeWait = async (workflow: string): Promise<string> => {
    const run = await store.createWorkflowRun({ workflow_name: workflow, user_message: '' });
    await store.claimPendingWorkflowRun(run.id);
    await store.pauseWorkflowRunForWait(
      run.id,
      {
        owner: 'node',
        nodeId: 'later',
        kind: 'time',
        pauseId: `time-${run.id}`,
        waitingSince: new Date(Date.now() - 60 * 60_000).toISOString(),
        resumeAt: new Date(Date.now() - 30 * 60_000).toISOString(),
      },
      { kind: 'started', stepName: 'later' }
    );
    return run.id;
  };
  const blocked = await timeWait('unreadable-source');
  // Three passes in the past, each failing to read the run's source: this host gives up on
  // it, and the last pass defers nothing, so the store still has it due.
  const failing = async (run: { id: string }) => ({
    kind: 'unavailable' as const,
    reason: 'source does not read',
    sourceError: new WorkflowSourceIntegrityError(`source of ${run.id} does not read`),
  });
  for (const minutesAgo of [20, 15, 10])
    await wakeDueWorkflowContinuations(store, new Date(Date.now() - minutesAgo * 60_000), failing);
  const eligible = await timeWait('deliver');
  expect((await store.listDueWorkflowContinuations(new Date(), 50)).map(run => run.id)).toContain(
    blocked
  );

  // Attention lists only the eligible run, and a pass now takes exactly that one. Attention
  // reads first: the pass defers what it cannot resume.
  const { json } = await captured(() =>
    workflowAttentionCommand(host, root, undefined, { all: true, labels: [], json: true })
  );
  const item = (json as { items: AttentionQueueItem[] }).items.find(
    found => found.kind === 'no_waker'
  );
  expect(item?.kind === 'no_waker' && item.continuations.map(due => due.runId)).toEqual([eligible]);
  const taken: string[] = [];
  await wakeDueWorkflowContinuations(store, new Date(), async run => {
    taken.push(run.id);
    return { kind: 'unavailable', reason: 'not resumed in this test' };
  });
  expect(taken).toEqual([eligible]);
});
