// @archon-test-isolated
/**
 * The chat operation tools as a conformance surface: each fixture's input goes to the tool its
 * operation names, through the parser its schema builds (as every provider parses a call) and
 * its handler, and the outcome is read back from the reply's JSON envelope. A signed-in user's
 * call builds the tools for that user, as a chat turn does.
 */
import { expect, test } from 'bun:test';
import { nativeToolInputParser } from '@archon/provider-contract';
import { readAttentionQueueItem } from '@archon/workflows/attention-queue';
import type { NativeTool } from '@archon/providers/types';
import type { Refusal } from '../operations/operation';
import {
  runOperatorConformance,
  type ConformanceHost,
  type SurfaceOutcome,
} from '../operations/operation.conformance';
import { operatorOperations } from '../operations/operator-operations';
import type { RunActor } from '../operations/run-authorization';
import { operationTools } from './operation-tools';
import { offSurfaceCliText } from './operation-tools.test-fixture';

async function callTool(
  tools: readonly NativeTool[],
  name: string,
  input: Record<string, unknown>
): Promise<SurfaceOutcome> {
  const tool = tools.find(candidate => candidate.name === name);
  if (tool === undefined) throw new Error(`No chat tool is named ${name}.`);
  const args = nativeToolInputParser(tool.inputSchema).parse(input);
  const { ok, refusal, ...result } = JSON.parse(await tool.handler(args)) as {
    ok: boolean;
    refusal: Refusal;
  };
  if (ok) return { ok: true, result };
  // A chat agent reads this message and may have no shell: it names inputs and operations.
  if (offSurfaceCliText(refusal.message)) {
    throw new Error(`Tool ${name} refused with CLI text: ${refusal.message}`);
  }
  return { ok: false, refusal };
}

/**
 * The chat tool runs inside the server, so on a server started with `--no-wake` the reply to
 * an answer must not say this host continues the run: it names the wakers and the resume.
 */
function noWakeServerAnswer(host: ConformanceHost): void {
  test('on a server that wakes no runs, an answer and the no_waker item name the same wakers, and the resume command', async () => {
    const run = await host.store.createWorkflowRun({
      workflow_name: 'ship',
      user_message: '',
      codebase_id: host.codebaseId,
      item_key: 'no-wake-answer',
    });
    await host.store.claimPendingWorkflowRun(run.id);
    await host.store.pauseWorkflowRunForWait(
      run.id,
      {
        owner: 'node',
        nodeId: 'review',
        kind: 'attention',
        form: 'approval',
        pauseId: 'first',
        waitingSince: new Date().toISOString(),
        message: 'Ship it?',
      },
      { kind: 'started', stepName: 'review' }
    );
    const item = await readAttentionQueueItem(host.deps.queue, run.id);
    if (item === null || item === undefined) throw new Error('the wait is not in the queue');
    // Loaded only now, so the database they open is the scratch home's.
    const { operatorAttentionQueue } = await import('../operations/attention-queue');
    const { createWorkflowHostStore } = await import('../workflows/sql-host');
    // As the server builds them: the queue and the answer from one host fact.
    const hostWaking = 'no_wake_server';
    const queue = operatorAttentionQueue(
      host.store,
      createWorkflowHostStore().isolation,
      hostWaking
    );
    const tools = operationTools(
      operatorOperations,
      { ...host.deps, queue, hostWaking },
      { kind: 'operator' },
      'chat_tool'
    );
    const answer = await callTool(tools, 'attentionAnswer', {
      ref: item.ref,
      choose: ['approve'],
    });
    expect(answer).toMatchObject({
      ok: true,
      result: {
        answered: 'run',
        runId: run.id,
        continuation: {
          kind: 'not_scheduled',
          // The server the chat runs in is the install's server, so it names no `archon serve`.
          wakeWith: ['archon workflow wake schedule install'],
          resumeCommand: `archon workflow resume --run ${run.id}`,
        },
      },
    });
    // The answered run is now due, and the scratch home has no waker record, so the queue's
    // no_waker item lists it (among other fixtures' runs), naming the wakers the answer named.
    const noWaker = (await queue.itemsWithoutRun?.())?.find(
      found => 'kind' in found && found.kind === 'no_waker'
    );
    expect(noWaker).toMatchObject({
      continuations: expect.arrayContaining([expect.objectContaining({ runId: run.id })]),
      wakeWith: ['archon workflow wake schedule install'],
    });
  });
}

runOperatorConformance(
  'chat',
  ({ deps, users }) => {
    const toolsFor = (actor: RunActor) =>
      operationTools(operatorOperations, deps, actor, 'chat_tool');
    const operatorTools = toolsFor({ kind: 'operator' });
    return {
      call: (name, input) => callTool(operatorTools, name, input),
      callAs: async (webIdentity, name, input) => {
        const user = await users.findUserByPlatformIdentity('web', webIdentity);
        if (user === null) throw new Error(`No user has the web identity ${webIdentity}.`);
        return callTool(toolsFor({ kind: 'user', userId: user.id }), name, input);
      },
    };
  },
  [noWakeServerAnswer],
  { signsIn: true, transcribed: true }
);
