// @archon-test-isolated
/**
 * The chat operation tools as a conformance surface: each fixture's input goes to the tool its
 * operation names, through the parser its schema builds (as every provider parses a call) and
 * its handler, and the outcome is read back from the reply's JSON envelope. A signed-in user's
 * call builds the tools for that user, as a chat turn does.
 */
import { expect, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import { nativeToolInputParser } from '@archon/provider-contract';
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
 * an answer or a signal must not say this host continues the run: it says whether another
 * waker does, and how to go on when none is known to.
 */
function noWakeServerContinuation(host: ConformanceHost): void {
  const pausedAt = new Date();
  const waits = {
    attention: { kind: 'attention', form: 'approval', message: 'Ship it?' },
    event: {
      kind: 'event',
      event: 'checks.complete',
      resumeAt: new Date(pausedAt.getTime() + 3_600_000).toISOString(),
    },
  } as const;

  /** Pause a fresh run at `kind`, then answer or signal it: its id and what the tool returned. */
  async function moveRun(tools: readonly NativeTool[], kind: keyof typeof waits) {
    const { id: runId } = await host.store.createWorkflowRun({
      workflow_name: 'ship',
      user_message: '',
      codebase_id: host.codebaseId,
    });
    await host.store.claimPendingWorkflowRun(runId);
    await host.store.pauseWorkflowRunForWait(
      runId,
      {
        owner: 'node',
        nodeId: 'review',
        pauseId: 'first',
        waitingSince: pausedAt.toISOString(),
        ...waits[kind],
      },
      { kind: 'started', stepName: 'review' }
    );
    const ref = `${runId}:first`;
    const outcome =
      kind === 'attention'
        ? await callTool(tools, 'attentionAnswer', { ref, choose: ['approve'] })
        : await callTool(tools, 'waitSignal', { ref });
    return { runId, outcome };
  }

  test('on a server that wakes no runs, an answer and a signal say whether another waker continues the run', async () => {
    // Loaded only now, so the database they open is the scratch home's.
    const { operatorAttentionQueue } = await import('../operations/attention-queue');
    const { createWorkflowHostStore } = await import('../workflows/sql-host');
    const { recordWakePass, wakerPassPath } = await import('../workflows/wake-last-pass');
    // As the server builds them: the queue and the continuation from one host fact.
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
    // The server the chat runs in is the install's server, so it names no `archon serve`.
    const wakeWith = ['archon workflow wake schedule install', 'archon workflow wake --watch'];
    const expectContinuation = async (kind: string, commands: boolean): Promise<string[]> => {
      const moved = [await moveRun(tools, 'attention'), await moveRun(tools, 'event')];
      for (const { runId, outcome } of moved) {
        if (!outcome.ok) throw new Error(JSON.stringify(outcome.refusal));
        const { runId: signalled = runId, ...continuation } = (
          outcome.result as { continuation: { runId?: string } }
        ).continuation;
        expect(signalled).toBe(runId);
        expect(continuation as object).toEqual(
          commands
            ? { kind, wakeWith, resumeCommand: `archon workflow resume --run ${runId}` }
            : { kind }
        );
      }
      return moved.map(({ runId }) => runId);
    };

    // The scratch home has no waker record, so the queue's no_waker item lists both runs, now
    // due (among other fixtures' runs), naming the wakers the results named.
    const due = await expectContinuation('not_scheduled', true);
    const noWaker = (await queue.itemsWithoutRun?.())?.find(
      found => 'kind' in found && found.kind === 'no_waker'
    );
    expect(noWaker).toMatchObject({
      continuations: expect.arrayContaining(due.map(runId => expect.objectContaining({ runId }))),
      wakeWith,
    });

    try {
      // A one-shot wake may run again, and nothing here knows when.
      await recordWakePass('once', true, []);
      await expectContinuation('waker_unknown', true);
      await recordWakePass('watch', true, []);
      await expectContinuation('scheduled', false);
    } finally {
      await rm(wakerPassPath('once'), { force: true });
      await rm(wakerPassPath('watch'), { force: true });
    }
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
  [noWakeServerContinuation],
  { signsIn: true, transcribed: true }
);
