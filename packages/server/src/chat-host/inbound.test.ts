import { beforeEach, afterEach, expect, mock, spyOn, test } from 'bun:test';
import { RunTriggers } from './run-triggers';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import type { ChatActor, ConnectedChat } from '@archon/chat-contract';
import type { RunActor } from '@archon/core/operations/run-authorization';
import type { HandleMessageContext } from '@archon/core/types';
import { parseAllowlist } from '@archon/core/utils/allowlist';
import { unusedOperatorDeps } from '@archon/core/test/operator-deps';
import { ConversationLockManager } from '@archon/core/utils/conversation-lock';
import { closeDatabase, getDatabase, resetDatabase } from '@archon/core/db/connection';
import * as userDb from '@archon/core/db/users';
import { createWorkflowRun, getWorkflowRun } from '@archon/core/db/workflows';
import { startRunLiveOwner } from '@archon/core/services/run-live-owner';
import { runLiveOwnerPath } from '@archon/core/services/run-owner-endpoint';
import { CONTAINER_ISOLATION_MARKER } from '@archon/workflows/schemas/run-metadata';
import { resumeRefusal } from '@archon/workflows/resource-start-store';
import type { RunOperationDeps } from '@archon/core/operations/run-operations';
import type { OperatorDeps } from '@archon/core/operations/operator-operations';
import * as messageFiles from '../services/message-files';
import { descriptor } from './fixtures/descriptor';
import { ChatPluginPlatform } from './platform';

const { findOrCreateUserByPlatformIdentity, setUserRole } = userDb;
const handleMessage = mock(async (..._args: unknown[]) => {});
mock.module('@archon/core', () => ({
  handleMessage,
  classifyAndFormatError: () => 'Message processing failed',
}));
// How this server continues a resumed or answered run; the table's resume and the answer's
// host step both reach it through the server's operator deps.
const continueRun = mock<RunOperationDeps['continueRun']>(async () => ({ ok: true }));
const resumeService = await import('../services/workflow-resume-service');
mock.module('../services/workflow-resume-service', () => ({
  ...resumeService,
  serverContinueRun: () => continueRun,
}));
const { readChatAllowlist, registerChatInbound } = await import('./inbound');
const { serverOperatorDeps } = await import('../services/operator-deps');
/** A continuation refused for capacity, with the state the store derives from the run. */
const refuseForCapacity = (): void => {
  continueRun.mockImplementationOnce(async run => ({
    ok: false,
    refusal: {
      code: 'resource_busy',
      message: 'busy',
      final: false,
      holderRunId: 'holder',
      state: resumeRefusal(run, undefined),
    },
  }));
};

let inbound: Parameters<ConnectedChat['onInbound']>[0];
let action: Parameters<ConnectedChat['onRunAction']>[0];
const readChatFile = mock<ConnectedChat['readFile']>(async () => ({
  status: 'unavailable',
  message: 'Share the file with the bot.',
}));
const sent = mock<ConnectedChat['send']>(async () => {});
const connection: ConnectedChat = {
  descriptor,
  closed: Promise.resolve(),
  start: async () => {},
  close: async () => {},
  send: sent,
  resultFooter: async () => {},
  runEvent: async () => {},
  attentionNotice: async () => ({}),
  readFile: readChatFile,
  onInbound: handler => {
    inbound = handler;
  },
  onRunAction: handler => {
    action = handler;
  },
};
const platform = new ChatPluginPlatform(
  descriptor,
  { request: operation => operation(connection) },
  {}
);
const platforms = new Map([[descriptor.id, platform]]);
const originalEnv = {
  home: process.env.ARCHON_HOME,
  database: process.env.DATABASE_URL,
  allowed: process.env.FIXTURE_ALLOWED_USERS,
};
let root: string;
let conversationId: string;
let userId: string;
let triggers: RunTriggers;
let operatorDeps: OperatorDeps;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'chat-inbound-'));
  process.env.ARCHON_HOME = root;
  delete process.env.DATABASE_URL;
  process.env.FIXTURE_ALLOWED_USERS = 'starter, other, admin';
  resetDatabase();
  handleMessage.mockClear();
  readChatFile.mockClear();
  sent.mockClear();
  continueRun.mockClear();
  userId = (await findOrCreateUserByPlatformIdentity(descriptor.id, 'starter')).id;
  conversationId = crypto.randomUUID();
  await getDatabase().query(
    `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id) VALUES ($1, $2, 'thread-1')`,
    [conversationId, descriptor.id]
  );
  registerChatInbound(
    connection,
    descriptor,
    readChatAllowlist(descriptor),
    platform,
    new ConversationLockManager(),
    (operatorDeps = serverOperatorDeps({
      platforms,
      webAdapter: {} as never,
      drainQueuedStarts: async () => ({
        hostIds: [],
        refusedStarts: [],
        retryingStarts: [],
        failures: [],
      }),
      triggerHostId: 'test-host',
      drainedHostIds: ['test-host'],
      wakes: false,
      appVersion: 'test',
    })),
    (triggers = new RunTriggers())
  );
});
afterEach(async () => {
  await closeDatabase();
  for (const [key, value] of [
    ['ARCHON_HOME', originalEnv.home],
    ['DATABASE_URL', originalEnv.database],
    ['FIXTURE_ALLOWED_USERS', originalEnv.allowed],
  ]) {
    if (value === undefined) delete process.env[key!];
    else process.env[key!] = value;
  }
  await removeTempTree(root);
});
/** Waits for what a turn does after the host accepted its message. */
async function until(done: () => Promise<boolean>): Promise<void> {
  while (!(await done())) await Bun.sleep(1);
}
const pauseRef = (runId: string): string => `${runId}:pause-1`;
const answer = (
  ref: string,
  choose: string[],
  platformUserId = 'starter',
  text?: string
): ReturnType<typeof action> =>
  action({
    action: 'answer',
    ref,
    choose,
    ...(text === undefined ? {} : { text }),
    sender: { platformUserId },
  });
async function run(paused = false) {
  const run = await createWorkflowRun({
    workflow_name: 'fixture',
    origin: { conversationId, userId },
    user_message: 'private message',
    working_path: root,
  });
  await getDatabase().query(
    "UPDATE remote_agent_workflow_runs SET status = 'running' WHERE id = $1",
    [run.id]
  );
  if (paused)
    await getDatabase().query(
      "UPDATE remote_agent_workflow_runs SET status = 'paused', metadata = $1 WHERE id = $2",
      [
        JSON.stringify({
          wait: {
            kind: 'attention',
            owner: 'node',
            nodeId: 'review',
            waitingSince: '2026-10-13T01:00:00.000Z',
            message: 'Review',
            pauseId: 'pause-1',
            form: 'approval',
          },
        }),
        run.id,
      ]
    );
  return run;
}

test('only allowlisted traffic resolves identity and dispatches through the conversation lock', async () => {
  const count = async () =>
    (
      await getDatabase().query<{ count: number }>(
        'SELECT COUNT(*) AS count FROM remote_agent_users'
      )
    ).rows[0]?.count;
  const before = await count();
  expect(
    await inbound({
      conversationId: 'thread-1',
      text: 'private message',
      sender: { platformUserId: 'blocked' },
    })
  ).toEqual({ status: 'rejected', reason: 'not_allowed' });
  expect(
    await action({
      runId: 'does-not-exist',
      action: 'cancel',
      sender: { platformUserId: 'blocked' },
    })
  ).toEqual({ status: 'rejected', reason: 'not_allowed' });
  expect(await count()).toBe(before);
  expect(handleMessage).not.toHaveBeenCalled();
  expect(
    await inbound({
      conversationId: 'thread-1',
      parentConversationId: 'parent',
      threadContext: 'history',
      text: 'private message',
      messageId: 'message-1',
      sender: { platformUserId: 'starter' },
    })
  ).toEqual({ status: 'accepted' });
  expect(handleMessage).toHaveBeenCalledWith(platform, 'thread-1', 'private message', {
    parentConversationId: 'parent',
    threadContext: 'history',
    actor: { kind: 'user', userId },
    // The chat agent's operation tools run over the server's deps.
    operatorDeps,
    onRunStarted: expect.any(Function),
  });
  // A run the assistant starts for the message is recorded as started by it.
  const context = handleMessage.mock.calls[0]?.[3] as HandleMessageContext | undefined;
  context?.onRunStarted?.({
    startId: null,
    receiptId: 'receipt-1',
    workflowName: 'build',
    status: 'admitted',
    runId: 'run-1',
    start: { receiptId: 'receipt-1', outcome: 'matched', bindings: [] },
  });
  expect(triggers.take('run-1')).toBe('message-1');
});

test('a failed sender lookup reaches core as unresolved, a message without a sender as unidentified', async () => {
  registerChatInbound(
    connection,
    descriptor,
    parseAllowlist(undefined),
    platform,
    new ConversationLockManager(),
    unusedOperatorDeps,
    new RunTriggers()
  );
  const send = (platformUserId: string) =>
    inbound({ conversationId: 'thread-1', text: 'hi', sender: { platformUserId } });
  const error = new Error('identity store unavailable');
  const lookup = spyOn(userDb, 'findOrCreateUserByPlatformIdentity').mockRejectedValueOnce(error);
  try {
    expect(await send('starter')).toEqual({ status: 'accepted' });
    expect(handleMessage.mock.lastCall?.[3]).toMatchObject({
      actor: { kind: 'unresolved', error },
    });
    handleMessage.mockClear();
    expect(await send('')).toEqual({ status: 'accepted' });
    await Bun.sleep(0);
    expect(handleMessage.mock.lastCall?.[3]).toMatchObject({ actor: { kind: 'unidentified' } });
  } finally {
    lookup.mockRestore();
  }
});

test('an allowlist that is set but names no valid entry refuses everyone and warns once', async () => {
  const value = ' ,  , ';
  process.env.FIXTURE_ALLOWED_USERS = value;
  const warn = mock((..._args: unknown[]) => {});
  const allowlist = readChatAllowlist(descriptor, { warn });
  // A plugin that reconnects registers again with the allowlist read at startup.
  for (let i = 0; i < 2; i++)
    registerChatInbound(
      connection,
      descriptor,
      allowlist,
      platform,
      new ConversationLockManager(),
      unusedOperatorDeps,
      new RunTriggers()
    );
  expect(warn).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(warn.mock.calls)).not.toContain(value);
  expect(
    await inbound({ conversationId: 'thread-1', text: 'hi', sender: { platformUserId: 'starter' } })
  ).toEqual({ status: 'rejected', reason: 'not_allowed' });
  expect(
    await action({
      runId: 'does-not-exist',
      action: 'cancel',
      sender: { platformUserId: 'starter' },
    })
  ).toEqual({ status: 'rejected', reason: 'not_allowed' });
  expect(handleMessage).not.toHaveBeenCalled();
});

test('starter cancel succeeds; another member is forbidden; admins can act', async () => {
  const started = await run();
  const owner = await startRunLiveOwner(started.id);
  try {
    expect(
      await action({ runId: started.id, action: 'cancel', sender: { platformUserId: 'other' } })
    ).toMatchObject({ status: 'forbidden' });
    expect((await getWorkflowRun(started.id))?.status).toBe('running');
    expect(
      await action({ runId: started.id, action: 'cancel', sender: { platformUserId: 'starter' } })
    ).toEqual({
      status: 'done',
      result: { kind: 'stopping', cleanupWarnings: [], cascadeFailures: 0 },
    });
  } finally {
    await owner.close();
  }
  const admin = await findOrCreateUserByPlatformIdentity(descriptor.id, 'admin');
  await setUserRole(admin.id, 'admin');
  const paused = await run(true);
  expect(await answer(pauseRef(paused.id), ['approve'], 'admin')).toMatchObject({
    status: 'done',
    result: { resumed: true },
  });
});

async function waiting(wait: Record<string, unknown>) {
  const started = await run();
  await getDatabase().query(
    "UPDATE remote_agent_workflow_runs SET status = 'paused', metadata = $1 WHERE id = $2",
    [
      JSON.stringify({
        wait: {
          kind: 'attention',
          owner: 'node',
          nodeId: 'hold',
          waitingSince: '2026-10-13T01:00:00.000Z',
          message: 'Pick a base',
          ...wait,
        },
      }),
      started.id,
    ]
  );
  return started.id;
}
const select = {
  pauseId: 'w1',
  form: 'select',
  options: [{ id: 'use-main' }, { id: 'use-dev' }],
};
const waitOf = async (runId: string) => (await getWorkflowRun(runId))?.metadata.wait;

test('an attention wait answered by ref is authorized, records the surface and resumes', async () => {
  const runId = await waiting(select);
  const ref = `${runId}:w1`;
  expect(await answer(ref, ['use-main'], 'other')).toMatchObject({ status: 'forbidden' });
  expect(await answer(`${runId}:w0`, ['use-main'])).toEqual({
    status: 'refused',
    message: expect.stringContaining(`as '${ref}'`),
  });
  expect(await answer(ref, ['use-elsewhere'])).toEqual({
    status: 'refused',
    message: expect.stringContaining('use-elsewhere'),
  });
  expect(await waitOf(runId)).not.toHaveProperty('answer');
  expect(continueRun).not.toHaveBeenCalled();
  expect(await answer(ref, ['use-dev'])).toEqual({
    status: 'done',
    result: { kind: 'answered', resumed: true },
  });
  expect(await waitOf(runId)).toMatchObject({
    answer: { decision: 'use-dev' },
    answeredVia: descriptor.id,
  });
});

test("a select wait's Other choice is recorded with its text, and refused without", async () => {
  const runId = await waiting({
    ...select,
    options: [...select.options, { id: 'other' }],
    other: true,
  });
  const ref = `${runId}:w1`;
  expect(await answer(ref, ['other'], 'starter', '')).toMatchObject({ status: 'refused' });
  expect(await waitOf(runId)).not.toHaveProperty('answer');
  expect(await answer(ref, ['other'], 'starter', 'Rebase first.')).toMatchObject({
    status: 'done',
  });
  expect(await waitOf(runId)).toMatchObject({
    answer: { decision: 'other', text: 'Rebase first.' },
  });
});

test('resume is authorized, and refuses an unanswered form', async () => {
  const unanswered = await waiting(select);
  expect(
    await action({ runId: unanswered, action: 'resume', sender: { platformUserId: 'other' } })
  ).toMatchObject({ status: 'forbidden' });
  expect(
    await action({ runId: unanswered, action: 'resume', sender: { platformUserId: 'starter' } })
  ).toEqual({
    status: 'refused',
    message: expect.stringContaining("waiting for an answer to its 'select' attention wait"),
  });
  expect(continueRun).not.toHaveBeenCalled();
});

test('resume of a running run whose owner is gone continues under the claim the owner check read', async () => {
  const killed = await run();
  const claim = (await getWorkflowRun(killed.id))?.metadata.execution_claim ?? null;
  expect(
    await action({ runId: killed.id, action: 'resume', sender: { platformUserId: 'starter' } })
  ).toEqual({ status: 'done', result: { kind: 'resumed', resumed: true } });
  // The continuation is pinned to the run the owner check read: a `running` run continues
  // only under the claim it held then (`checkedResumeCursor`).
  const [checked] = continueRun.mock.calls[0] ?? [];
  expect(checked?.status).toBe('running');
  expect(checked?.metadata.execution_claim ?? null).toEqual(claim);
});

test.each([
  {
    code: 'checkout_released',
    message: 'worktree removed; restart it',
    final: true,
    gone: true,
    restartCommand: 'archon workflow restart',
  },
  {
    code: 'item_held',
    message: "Item 'issue-7' is held by run holder.",
    final: false,
    holderRunId: 'holder',
  },
  { code: 'run_limit_full', message: 'The run limit is full.', final: false },
  { code: 'not_continuable_here', message: 'Not here.', final: true, reason: 'container run' },
] as const)(
  'a resume whose continuation is refused as $code is refused, as the CLI refuses it',
  async refusal => {
    const failed = await run();
    await getDatabase().query(
      "UPDATE remote_agent_workflow_runs SET status = 'failed' WHERE id = $1",
      [failed.id]
    );
    continueRun.mockImplementationOnce(async () => ({ ok: false, refusal }));
    expect(
      await action({ runId: failed.id, action: 'resume', sender: { platformUserId: 'starter' } })
    ).toEqual({ status: 'refused', message: refusal.message });
  }
);

test('a recorded rejection whose continuation is refused carries the refusal', async () => {
  const paused = await run(true);
  continueRun.mockImplementationOnce(async () => ({
    ok: false,
    refusal: { code: 'run_limit_full', message: 'The run limit is full.', final: false },
  }));
  expect(await answer(pauseRef(paused.id), ['reject'], 'starter', 'no')).toEqual({
    status: 'done',
    result: {
      kind: 'answered',
      resumed: false,
      refusal: { kind: 'run_limit_full', message: 'The run limit is full.' },
    },
  });
});

test('an answer whose continuation is refused for capacity reports a wait only for a run that keeps its place', async () => {
  // An answered pause keeps its place as a capacity waiter.
  const answered = await waiting(select);
  refuseForCapacity();
  expect(await answer(`${answered}:w1`, ['use-dev'])).toEqual({
    status: 'done',
    result: {
      kind: 'answered',
      resumed: false,
      waitingForCapacity: true,
      refusal: { kind: 'resource_busy', message: 'busy' },
    },
  });
  // A resume refused for capacity refuses the action, as every other refusal does.
  const failed = await run();
  await getDatabase().query(
    "UPDATE remote_agent_workflow_runs SET status = 'failed' WHERE id = $1",
    [failed.id]
  );
  refuseForCapacity();
  expect(
    await action({ runId: failed.id, action: 'resume', sender: { platformUserId: 'starter' } })
  ).toEqual({ status: 'refused', message: 'busy' });
});

test('a failed continuation reports the recorded answer as not resumed, not refused', async () => {
  const paused = await run(true);
  continueRun.mockImplementationOnce(async () => {
    throw new Error('resume failed');
  });
  expect(await answer(pauseRef(paused.id), ['approve'])).toEqual({
    status: 'done',
    result: { kind: 'answered', resumed: false },
  });
  expect((await getWorkflowRun(paused.id))?.metadata.wait).toMatchObject({
    answer: { decision: 'approve' },
  });
});

test('a refused cancel carries an abandon hint exactly when the engine names abandon next', async () => {
  const started = await run();
  expect(
    await action({ runId: started.id, action: 'cancel', sender: { platformUserId: 'starter' } })
  ).toMatchObject({
    status: 'refused',
    abandonHint: expect.stringContaining(`archon workflow abandon --run ${started.id}`),
  });
  expect((await getWorkflowRun(started.id))?.status).toBe('running');

  // Two `not_stopped` refusals, one each way, so a rule read from the code cannot pass.
  // A container run whose container is not tracked: the engine names abandon next.
  const container = await run();
  await getDatabase().query('UPDATE remote_agent_workflow_runs SET metadata = $1 WHERE id = $2', [
    JSON.stringify({ [CONTAINER_ISOLATION_MARKER.key]: CONTAINER_ISOLATION_MARKER.value }),
    container.id,
  ]);
  expect(
    await action({ runId: container.id, action: 'cancel', sender: { platformUserId: 'starter' } })
  ).toMatchObject({ status: 'refused', abandonHint: expect.any(String) });

  // A listener that does not prove who it is may be the live owner: no abandon.
  const unproven = await run();
  let reply = 'not an owner\n';
  const owner = createServer(socket => {
    socket.on('data', () => socket.end(reply));
  });
  await new Promise<void>(resolve => owner.listen(runLiveOwnerPath(unproven.id), resolve));
  try {
    const refused = await action({
      runId: unproven.id,
      action: 'cancel',
      sender: { platformUserId: 'starter' },
    });
    expect(refused).toMatchObject({ status: 'refused' });
    expect(refused).not.toHaveProperty('abandonHint');

    // An owner that answers but is not detached is asked to stop the run instead.
    reply = `${JSON.stringify({ kind: 'unsupported' })}\n`;
    expect(
      await action({ runId: unproven.id, action: 'cancel', sender: { platformUserId: 'starter' } })
    ).toEqual({
      status: 'done',
      result: { kind: 'stopping', cleanupWarnings: [], cascadeFailures: 0 },
    });
    expect((await getWorkflowRun(unproven.id))?.metadata.stop_requested).toBeDefined();
  } finally {
    await new Promise(resolve => owner.close(resolve));
  }
});

const withFile = (platformUserId = 'starter') =>
  inbound({
    conversationId: 'thread-1',
    text: 'use the file',
    files: [{ id: 'F1' }],
    sender: { platformUserId },
  });

test('the files of a message are on disk for its turn and gone after it', async () => {
  readChatFile.mockResolvedValueOnce({
    status: 'read',
    name: '../spec.txt',
    mimeType: 'text/plain',
    data: Buffer.from('the spec').toString('base64'),
  });
  const order: string[] = [];
  const read: { path: string; content: string }[] = [];
  handleMessage.mockImplementationOnce(async (...args) => {
    const { attachedFiles = [] } = args[3] as HandleMessageContext;
    for (const { path } of attachedFiles)
      read.push({ path, content: await readFile(path, 'utf8') });
    order.push('turn ended');
  });
  const { removeUploadedFiles } = messageFiles;
  const removal = spyOn(messageFiles, 'removeUploadedFiles').mockImplementation(async files => {
    order.push('removal began');
    await removeUploadedFiles(files);
    order.push('removed');
  });
  try {
    expect(await withFile()).toEqual({ status: 'accepted' });
    await until(async () => order.includes('removed') && order.includes('turn ended'));
  } finally {
    removal.mockRestore();
  }
  expect(order).toEqual(['turn ended', 'removal began', 'removed']);
  const uploads = join(root, 'artifacts', 'uploads');
  expect(read).toEqual([{ path: expect.any(String), content: 'the spec' }]);
  expect(dirname(read[0]?.path ?? '')).toBe(uploads);
  expect(await readdir(uploads)).toEqual([]);
});

test('a message whose file cannot be had says why and never reaches the assistant', async () => {
  await withFile();
  await until(async () => sent.mock.calls.length > 0);
  expect(sent.mock.calls.map(([params]) => params)).toEqual([
    { conversationId: 'thread-1', text: 'Share the file with the bot.', metadata: undefined },
  ]);
  expect(handleMessage).not.toHaveBeenCalled();
});

test('no file is read for a sender who is not on the allowlist', async () => {
  expect(await withFile('blocked')).toEqual({ status: 'rejected', reason: 'not_allowed' });
  expect(readChatFile).not.toHaveBeenCalled();
});

test('message failures send an error reply despite the lock swallowing handler failures', async () => {
  registerChatInbound(
    connection,
    descriptor,
    readChatAllowlist(descriptor),
    platform,
    new ConversationLockManager(),
    unusedOperatorDeps,
    new RunTriggers()
  );
  handleMessage.mockRejectedValueOnce(new Error('PRIVATE_USER_MESSAGE'));
  await inbound({
    conversationId: 'thread-1',
    text: 'private message',
    sender: { platformUserId: 'starter' },
  });
  await Bun.sleep(0);
  expect(sent.mock.calls).toEqual([
    [expect.objectContaining({ conversationId: 'thread-1', text: 'Message processing failed' })],
  ]);
});

// The core actor is deliberately wider than identities a chat plugin can assert.
const operator: RunActor = { kind: 'operator' };
// @ts-expect-error An operator cannot cross the chat identity boundary.
const chatActor: ChatActor = operator;
void chatActor;
