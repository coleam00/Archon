import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { RunTriggers } from './run-triggers';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_TEST_TIMEOUT_MS, removeTempTree } from '@archon/paths/test-utils';
import { chatRunEventSchema, type ConnectedChat, type ChatRunEvent } from '@archon/chat-contract';
import { serializeRunUsage } from '@archon/workflows/schemas/run-usage';
import {
  gateAttention,
  isApprovalContext,
  terminalWorkflowRunStatusSchema,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import * as owner from '@archon/workflows/pause-answer';
import {
  OWNER_SENTINEL,
  PAUSED_RUN_FIXTURES,
  pauseAnswerProblems,
} from '@archon/workflows/test-utils';
import { closeDatabase, getDatabase, resetDatabase } from '@archon/core/db/connection';
import { createWorkflowRun, pauseWorkflowRun } from '@archon/core/db/workflows';
import { failWorkflowRun } from '@archon/core/db/workflow-run-transitions';
import * as workflowEventDb from '@archon/core/db/workflow-events';
import * as workflowDb from '@archon/core/db/workflows';
import {
  finishNodeExecution,
  newNodeInvocation,
  startNodeExecution,
} from '@archon/workflows/node-execution';
import {
  serializeNodeEmitter,
  serializeNodeStateRecord,
} from '@archon/workflows/node-record-serialization';
import {
  getWorkflowEventEmitter,
  type WorkflowEmitterEvent,
} from '@archon/workflows/event-emitter';
import { ChatSupervisor } from './supervisor';
import { ChatPluginPlatform } from './platform';
import { subscribeChatRunEvents, projectRunEvent } from './run-events';
import { descriptor } from './fixtures/descriptor';

let root: string;
const env = { home: process.env.ARCHON_HOME, database: process.env.DATABASE_URL };
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'chat-events-'));
  process.env.ARCHON_HOME = root;
  delete process.env.DATABASE_URL;
  resetDatabase();
});
afterEach(async () => {
  await closeDatabase();
  if (env.home === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = env.home;
  if (env.database === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = env.database;
  await removeTempTree(root);
});

async function createRun(platform: string, background = false) {
  const conversationId = crypto.randomUUID();
  await getDatabase().query(
    `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id) VALUES ($1, $2, $3)`,
    [conversationId, platform, `thread-${platform}`]
  );
  const workerId = crypto.randomUUID();
  if (background) {
    await getDatabase().query(
      `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id) VALUES ($1, $2, $3)`,
      [workerId, platform, `worker-${platform}`]
    );
  }
  return createWorkflowRun({
    workflow_name: 'fixture',
    user_message: 'private',
    origin: background
      ? { conversationId: workerId, parentConversationId: conversationId }
      : { conversationId },
    metadata: serializeRunUsage({ costUsd: 0.25 }),
  });
}

test.each([false, true])(
  'owning-plugin routing and presentation with background=%s',
  async background => {
    const first: ChatRunEvent[] = [];
    const second: ChatRunEvent[] = [];
    const make = (id: string, events: ChatRunEvent[]) => {
      const supervisor = new ChatSupervisor(
        { descriptor: { ...descriptor, id }, argv: [process.execPath] },
        () => {},
        () => {}
      );
      const connection: ConnectedChat = {
        descriptor,
        closed: Promise.resolve(),
        start: async () => {},
        close: async () => {},
        send: async () => {},
        resultFooter: async () => {},
        onInbound() {},
        onRunAction() {},
        attentionNotice: async () => ({}),
        runEvent: async event => {
          events.push(event);
        },
      };
      supervisor.request = operation => operation(connection);
      return supervisor;
    };
    const plugins = new Map([
      ['fixture-chat', make('fixture-chat', first)],
      ['other-chat', make('other-chat', second)],
    ]);
    // The inbound message that started the first run, as the chat host recorded it.
    const triggers = new RunTriggers();
    const unsubscribe = subscribeChatRunEvents(plugins, new Map(), triggers);
    try {
      const runs = await Promise.all(
        ['fixture-chat', 'other-chat', 'web'].map(platform => createRun(platform, background))
      );
      triggers.record(runs[0]!.id, 'message-1');
      const emitter = getWorkflowEventEmitter();
      for (const [index, run] of runs.entries()) {
        emitter.registerRun(run.id, `thread-${['fixture-chat', 'other-chat', 'web'][index]}`);
        emitter.emit({
          type: 'workflow_started',
          runId: run.id,
          workflowName: run.workflow_name,
          conversationId: run.conversation_id,
          transcriptPath: '/private/path',
        });
        emitter.emit({ type: 'node_started', runId: run.id, nodeId: 'node', nodeName: 'Node' });
        // An older binary may write the legacy outcome on a running row; a pause shows none.
        await getDatabase().query(
          `UPDATE remote_agent_workflow_runs SET outcome = 'succeeded' WHERE id = $1`,
          [run.id]
        );
        emitter.emit({
          type: 'approval_pending',
          runId: run.id,
          nodeId: 'gate',
          message: 'Choose',
        });
        emitter.unregisterRun(run.id);
        await getDatabase().query(
          `UPDATE remote_agent_workflow_runs
           SET status = 'completed', outcome = NULL, completed_outcome = 'built' WHERE id = $1`,
          [run.id]
        );
        emitter.emit({
          type: 'workflow_completed',
          runId: run.id,
          workflowName: run.workflow_name,
          duration: 10,
        });
      }
      const deadline = Date.now() + DEFAULT_TEST_TIMEOUT_MS;
      while (first.length < 4 || second.length < 4) {
        if (Date.now() > deadline) throw new Error('Events were not forwarded');
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      expect(first.map(event => event.runId)).toEqual(Array(4).fill(runs[0]!.id));
      expect(second.map(event => event.runId)).toEqual(Array(4).fill(runs[1]!.id));
      expect(first[0]).toMatchObject({
        conversationId: 'thread-fixture-chat',
        triggerMessageId: 'message-1',
      });
      expect(second[0]).not.toHaveProperty('triggerMessageId');
      expect(first[2]).toMatchObject({ type: 'approval_pending' });
      expect(first[2]).not.toHaveProperty('authoredOutcome');
      expect(first[3]).toEqual({
        type: 'terminal',
        runId: runs[0]!.id,
        status: 'completed',
        completedOutcome: 'built',
        totalCostUsd: 0.25,
      });
      expect(JSON.stringify(first)).not.toContain('/private/path');
      expect(
        projectRunEvent({ type: 'container_lifecycle', runId: 'run', phase: 'created' })
      ).toBeUndefined();
      unsubscribe();
      emitter.emit({
        type: 'workflow_completed',
        runId: runs[0]!.id,
        workflowName: 'fixture',
        duration: 0,
      });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(first).toHaveLength(4);
    } finally {
      unsubscribe();
    }
  }
);

test('terminal chat statuses conform exactly to engine terminal statuses', () => {
  const terminal = chatRunEventSchema.options.find(
    branch => branch.shape.type.value === 'terminal'
  );
  expect(terminal).toBeDefined();
  const statuses = terminalWorkflowRunStatusSchema.options;
  for (const status of statuses) {
    expect(chatRunEventSchema.safeParse({ type: 'terminal', runId: 'run', status }).success).toBe(
      true
    );
  }
  expect(terminal?.shape).toHaveProperty('status');
  if (terminal && 'status' in terminal.shape) {
    expect(new Set(terminal.shape.status.options)).toEqual(new Set(statuses));
  }
});

test('a stalled plugin does not delay run events for another plugin', async () => {
  const delivered: ChatRunEvent[] = [];
  const make = (id: string, runEvent: ConnectedChat['runEvent']) => {
    const supervisor = new ChatSupervisor(
      { descriptor: { ...descriptor, id }, argv: [process.execPath] },
      () => {},
      () => {}
    );
    supervisor.runEvent = runEvent;
    return supervisor;
  };
  const plugins = new Map([
    ['fixture-chat', make('fixture-chat', () => new Promise<void>(() => {}))],
    [
      'other-chat',
      make('other-chat', async event => {
        delivered.push(event);
      }),
    ],
  ]);
  const unsubscribe = subscribeChatRunEvents(plugins, new Map(), new RunTriggers());
  try {
    const stalled = await createRun('fixture-chat');
    const healthy = await createRun('other-chat');
    const emitter = getWorkflowEventEmitter();
    for (const run of [stalled, stalled, healthy]) {
      emitter.emit({
        type: 'node_started',
        runId: run.id,
        nodeId: 'node',
        nodeName: 'Node',
      });
    }
    const deadline = Date.now() + DEFAULT_TEST_TIMEOUT_MS;
    while (delivered.length < 1) {
      if (Date.now() > deadline) throw new Error('Healthy plugin was blocked');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    expect(delivered.map(event => event.runId)).toEqual([healthy.id]);
  } finally {
    unsubscribe();
  }
});

test('a cancelled run carries its cancellation reason to the plugin', async () => {
  const delivered: ChatRunEvent[] = [];
  const supervisor = new ChatSupervisor(
    { descriptor, argv: [process.execPath] },
    () => {},
    () => {}
  );
  supervisor.runEvent = async event => {
    delivered.push(event);
  };
  const unsubscribe = subscribeChatRunEvents(
    new Map([['fixture-chat', supervisor]]),
    new Map(),
    new RunTriggers()
  );
  try {
    const run = await createRun('fixture-chat');
    getWorkflowEventEmitter().emit({
      type: 'workflow_cancelled',
      runId: run.id,
      nodeId: 'node',
      reason: 'Cancelled by the run owner',
    });
    const deadline = Date.now() + DEFAULT_TEST_TIMEOUT_MS;
    while (delivered.length < 1) {
      if (Date.now() > deadline) throw new Error('Event was not forwarded');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    expect(delivered[0]).toMatchObject({
      type: 'terminal',
      status: 'cancelled',
      error: 'Cancelled by the run owner',
    });
  } finally {
    unsubscribe();
  }
});

async function recordNodeFailure(record: ReturnType<typeof finishNodeExecution>): Promise<void> {
  await workflowEventDb.insertWorkflowEvent(
    (sql, params) => getDatabase().query(sql, params),
    serializeNodeStateRecord(record)
  );
}

/** Fail `run` at node `check` with `failureKind`, as the engine records it. */
async function failRunAt(
  runId: string,
  failureKind: 'schema_unmet' | 'timeout'
): Promise<Awaited<ReturnType<typeof failWorkflowRun>>> {
  await getDatabase().query(
    `UPDATE remote_agent_workflow_runs SET status = 'running' WHERE id = $1`,
    [runId]
  );
  await recordNodeFailure(
    finishNodeExecution(
      startNodeExecution({
        runId,
        path: 'check',
        node: { id: 'check', kind: 'agent', source: { kind: 'inline', prompt: 'check' } },
        invocation: newNodeInvocation(),
      }),
      { status: 'failed', error: `failed with ${failureKind}`, failureKind },
      { durationMs: 5 }
    )
  );
  return failWorkflowRun(runId, 'Node check failed');
}

function collectingSupervisor(delivered: ChatRunEvent[]): ChatSupervisor {
  const supervisor = new ChatSupervisor(
    { descriptor, argv: [process.execPath] },
    () => {},
    () => {}
  );
  supervisor.runEvent = async event => {
    delivered.push(event);
  };
  return supervisor;
}

async function waitFor(delivered: ChatRunEvent[], count: number): Promise<void> {
  const deadline = Date.now() + DEFAULT_TEST_TIMEOUT_MS;
  while (delivered.length < count) {
    if (Date.now() > deadline) throw new Error('Events were not forwarded');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test('a failed run keeps the kind of its own failure when routing lags behind a later one', async () => {
  const delivered: ChatRunEvent[] = [];
  const unsubscribe = subscribeChatRunEvents(
    new Map([['fixture-chat', collectingSupervisor(delivered)]]),
    new Map(),
    new RunTriggers()
  );
  let release: () => void = () => {};
  const held = new Promise<void>(resolve => {
    release = resolve;
  });
  const realGetRun = workflowDb.getWorkflowRun;
  const getRun = spyOn(workflowDb, 'getWorkflowRun').mockImplementation(async id => {
    await held;
    return realGetRun(id);
  });
  try {
    const run = await createRun('fixture-chat');
    const first = await failRunAt(run.id, 'schema_unmet');
    expect(first).toEqual({ failed: true, failureKind: 'schema_unmet' });
    // As the engine does: the event carries the kind its own failure write recorded.
    getWorkflowEventEmitter().emit({
      type: 'workflow_failed',
      runId: run.id,
      workflowName: run.workflow_name,
      error: 'Node check failed',
      failureKind: first.failureKind,
    });
    // The run resumes and fails again, differently, before routing gets to the event.
    await failRunAt(run.id, 'timeout');
    release();
    await waitFor(delivered, 1);
    expect(delivered[0]).toMatchObject({
      type: 'terminal',
      status: 'failed',
      failureKind: 'schema_unmet',
    });
  } finally {
    release();
    getRun.mockRestore();
    unsubscribe();
  }
});

test('a failed node and its failed run carry the recorded failure kind to the plugin', async () => {
  const delivered: ChatRunEvent[] = [];
  const supervisor = new ChatSupervisor(
    { descriptor, argv: [process.execPath] },
    () => {},
    () => {}
  );
  supervisor.runEvent = async event => {
    delivered.push(event);
  };
  const unsubscribe = subscribeChatRunEvents(
    new Map([['fixture-chat', supervisor]]),
    new Map(),
    new RunTriggers()
  );
  try {
    const run = await createRun('fixture-chat');
    await getDatabase().query(
      `UPDATE remote_agent_workflow_runs SET status = 'running' WHERE id = $1`,
      [run.id]
    );
    // The error text names no kind; only the recorded kind may reach the plugin.
    const failedNode = finishNodeExecution(
      startNodeExecution({
        runId: run.id,
        path: 'check',
        node: { id: 'check', kind: 'agent', source: { kind: 'inline', prompt: 'check' } },
        invocation: newNodeInvocation(),
      }),
      { status: 'failed', error: 'the answer was rejected', failureKind: 'schema_unmet' },
      { durationMs: 5 }
    );
    await recordNodeFailure(failedNode);
    const { failureKind } = await failWorkflowRun(run.id, 'Node check failed');
    const emitter = getWorkflowEventEmitter();
    const nodeEvent = serializeNodeEmitter(failedNode);
    if (nodeEvent === undefined) throw new Error('expected a node_failed emitter event');
    emitter.emit(nodeEvent);
    emitter.emit({
      type: 'workflow_failed',
      runId: run.id,
      workflowName: run.workflow_name,
      error: 'Node check failed',
      failureKind,
    });
    const deadline = Date.now() + DEFAULT_TEST_TIMEOUT_MS;
    while (delivered.length < 2) {
      if (Date.now() > deadline) throw new Error('Events were not forwarded');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    expect(delivered[0]).toMatchObject({
      type: 'node_state',
      state: 'failed',
      error: 'the answer was rejected',
      failureKind: 'schema_unmet',
    });
    expect(delivered[1]).toMatchObject({
      type: 'terminal',
      status: 'failed',
      failureKind: 'schema_unmet',
    });
  } finally {
    unsubscribe();
  }
});

test('a failed event for a run that has since completed carries no outcome', async () => {
  const delivered: ChatRunEvent[] = [];
  const supervisor = new ChatSupervisor(
    { descriptor, argv: [process.execPath] },
    () => {},
    () => {}
  );
  supervisor.runEvent = async event => {
    delivered.push(event);
  };
  const unsubscribe = subscribeChatRunEvents(
    new Map([['fixture-chat', supervisor]]),
    new Map(),
    new RunTriggers()
  );
  try {
    const run = await createRun('fixture-chat');
    // The run was resumed in place and completed before the failed event was routed.
    await getDatabase().query(
      `UPDATE remote_agent_workflow_runs
       SET status = 'completed', completed_outcome = 'built' WHERE id = $1`,
      [run.id]
    );
    getWorkflowEventEmitter().emit({
      type: 'workflow_failed',
      runId: run.id,
      workflowName: run.workflow_name,
      error: 'boom',
    });
    const deadline = Date.now() + DEFAULT_TEST_TIMEOUT_MS;
    while (delivered.length < 1) {
      if (Date.now() > deadline) throw new Error('Event was not forwarded');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    expect(delivered[0]).toMatchObject({ type: 'terminal', status: 'failed' });
    expect(delivered[0]).not.toHaveProperty('completedOutcome');
    expect(delivered[0]).not.toHaveProperty('authoredOutcome');
  } finally {
    unsubscribe();
  }
});

test('suspended and prior-success nodes retain the Slack rendering states', () => {
  expect(
    projectRunEvent({
      type: 'node_suspended',
      runId: 'run',
      nodeId: 'node',
      nodeName: 'Node',
      execution: {
        runId: 'run',
        path: 'node',
        node: { id: 'node', kind: 'workflow' },
        invocation: { id: 'inv', startedAt: '2026-10-13T00:00:00Z', loopPath: [] },
        attempt: { id: 'attempt', startedAt: '2026-10-13T00:00:00Z' },
        binding: {},
        timing: { startedAt: '2026-10-13T00:00:00Z' },
        spend: {
          tokens: { source: 'unavailable', reason: 'not_applicable' },
          costUsd: { source: 'unavailable', reason: 'not_applicable' },
          stopReason: { source: 'unavailable', reason: 'not_applicable' },
          numTurns: { source: 'unavailable', reason: 'not_applicable' },
        },
        accounting: 'node',
        lifecycle: { status: 'suspended', point: 'child_workflow' },
      },
    })
  ).toMatchObject({ type: 'node_state', state: 'running' });
  expect(
    projectRunEvent({
      type: 'node_skipped_prior_success',
      runId: 'run',
      nodeId: 'node',
      nodeName: 'Node',
    })
  ).toMatchObject({ type: 'node_state', state: 'completed' });
});

/** The event the engine emits when `run`'s gate paused, as `pauseGateRespectingExternalTransition` builds it. */
function pendingEvent(run: WorkflowRun): WorkflowEmitterEvent {
  const approval = run.metadata.approval;
  if (!isApprovalContext(approval)) throw new Error(`fixture ${run.id} has no gate`);
  const gate = gateAttention(run.id, approval);
  return {
    type: 'approval_pending',
    runId: run.id,
    nodeId: approval.nodeId,
    message: approval.message,
    pauseId: approval.pauseId,
    ...(gate?.kind === 'awaiting_response' ? { gate } : {}),
  };
}

const GATE_FIXTURES = PAUSED_RUN_FIXTURES.filter(({ run }) => run.metadata.wait === undefined);

const projectedAnswers = (run: WorkflowRun): string => {
  const projected = projectRunEvent(pendingEvent(run));
  return projected?.type === 'approval_pending' ? (projected.answerLines ?? []).join('\n') : '';
};

test.each(GATE_FIXTURES.map(fixture => [fixture.name, fixture] as const))(
  'an approval projection for a %s says exactly its answers, by its ref',
  (_name, fixture) => {
    expect(pauseAnswerProblems(projectedAnswers(fixture.run), fixture)).toEqual([]);
    const lines = spyOn(owner, 'pauseAnswerLines').mockReturnValue([OWNER_SENTINEL]);
    try {
      expect(projectedAnswers(fixture.run)).toBe(OWNER_SENTINEL);
    } finally {
      lines.mockRestore();
    }
  }
);

test.each([
  ['one sub-run', { type: 'child_workflow', childRunId: 'child-1' }],
  ['fan-out sub-runs', { type: 'fan_out', childRunIds: ['child-1', 'child-2'] }],
] as const)('a parent paused on %s publishes no answer of its own', (_name, block) => {
  const parent = {
    ...PAUSED_RUN_FIXTURES[0]!.run,
    metadata: { approval: { nodeId: 'sub', pauseId: 'p1', message: 'Waiting', ...block } },
  };
  const projected = projectRunEvent(pendingEvent(parent));
  expect(projected).toMatchObject({ type: 'approval_pending', decisions: [] });
  expect(projected).not.toHaveProperty('answerLines');
});

test.each(['matching', 'stale-pause', 'stale-node', 'missing-platform'] as const)(
  'child guidance routing: %s',
  async identity => {
    const delivered: ChatRunEvent[] = [];
    const supervisor = new ChatSupervisor(
      { descriptor, argv: [process.execPath] },
      () => {},
      () => {}
    );
    let routed!: () => void;
    const finished = new Promise<void>(resolve => {
      routed = resolve;
    });
    supervisor.runEvent = async event => {
      delivered.push(event);
      if (event.type === 'terminal') routed();
    };
    const platform = new ChatPluginPlatform(
      { ...descriptor, workflowCommand: { prefix: '/archon-workflow ' } },
      supervisor,
      {}
    );
    const unsubscribe = subscribeChatRunEvents(
      new Map([[descriptor.id, supervisor]]),
      identity === 'missing-platform' ? new Map() : new Map([[descriptor.id, platform]]),
      new RunTriggers()
    );
    try {
      const run = await createRun(descriptor.id);
      await getDatabase().query(
        "UPDATE remote_agent_workflow_runs SET status = 'running' WHERE id = $1",
        [run.id]
      );
      await pauseWorkflowRun(run.id, {
        nodeId: 'sub',
        pauseId: 'current',
        type: 'child_workflow',
        childRunId: 'child-full-id',
        message: 'Waiting',
      });
      const emitter = getWorkflowEventEmitter();
      emitter.emit({
        type: 'approval_pending',
        runId: run.id,
        nodeId: identity === 'stale-node' ? 'other' : 'sub',
        pauseId: identity === 'stale-pause' ? 'old' : 'current',
        message: 'Waiting',
      });
      emitter.emit({
        type: 'workflow_completed',
        runId: run.id,
        workflowName: 'fixture',
        duration: 0,
      });
      await finished;
      const card = delivered.find(event => event.type === 'approval_pending');
      if (identity === 'matching') {
        // A run operation is a CLI command on every chat surface.
        expect(card?.message).toContain('archon workflow attention child-full-id');
        expect(card?.message).not.toContain('/archon-workflow');
      } else if (identity === 'missing-platform') {
        expect(card).toBeUndefined();
      } else {
        expect(card?.message).toBe('Waiting');
      }
    } finally {
      unsubscribe();
    }
  }
);
