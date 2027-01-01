/**
 * The steer operation's conformance fixtures: every surface (core called directly, the CLI,
 * HTTP, chat tools, MCP) runs them through its own transport, from `runOperatorConformance`,
 * and must return the same result, or the same refusal, for the same input.
 */
import { describe, expect, test } from 'bun:test';
import { finishNodeExecution, startNodeExecution } from '@archon/workflows/node-execution';
import { serializeNodeStateRecord } from '@archon/workflows/node-record-serialization';
import type { NodeExecutionRecord } from '@archon/workflows/schemas/node-execution';
import { invokeOperation } from './operation';
import type { ConformanceHost, SurfaceOutcome } from './operation.conformance';
import { operatorOperations } from './operator-operations';
import type { RunSteerRefusal } from './run-steer-operation';

/** The steer operation's fixtures, over the install `host` opens. */
export function runSteerConformance(host: ConformanceHost): void {
  describe('run steer', () => {
    const { call } = host;

    /** A running run no process owns. */
    async function runningRun(fields: { item?: string; userId?: string } = {}): Promise<string> {
      const run = await host.store.createWorkflowRun({
        workflow_name: 'review',
        user_message: '',
        codebase_id: host.codebaseId,
        ...(fields.item === undefined ? {} : { item_key: fields.item }),
        ...(fields.userId === undefined ? {} : { origin: { userId: fields.userId } }),
      });
      await host.store.claimPendingWorkflowRun(run.id);
      return run.id;
    }

    /** Starts a step of `runId` on a provider that takes messages, or one that does not. */
    async function startStep(
      runId: string,
      path: string,
      { provider = 'claude', takesMessages = true } = {}
    ): Promise<NodeExecutionRecord> {
      const started = startNodeExecution({
        runId,
        path,
        node: { id: path, kind: 'agent', source: { kind: 'inline', prompt: 'p' } },
        invocation: { id: crypto.randomUUID(), startedAt: new Date().toISOString(), loopPath: [] },
        provider,
      });
      const execution = { ...started, binding: { ...started.binding, takesMessages } };
      await host.store.persistWorkflowEvent(serializeNodeStateRecord(execution));
      return execution;
    }

    async function messagesOf(runId: string): Promise<{ step: string | null; data: unknown }[]> {
      const rows = await host.store.listEventsForRuns([runId], ['operator_message']);
      return (rows.get(runId) ?? []).map(row => ({ step: row.step_name, data: row.data }));
    }

    // The message is prose for whoever reads it, so only its presence is compared.
    const refused = (code: RunSteerRefusal['code'], fields: object = {}): SurfaceOutcome => ({
      ok: false,
      refusal: { code, message: expect.any(String), ...fields } as RunSteerRefusal,
    });

    test('a message is recorded for the live attempt with who sent it, and a second keeps the first', async () => {
      const item = 'steer-item';
      const runId = await runningRun({ item });
      const { attempt } = await startStep(runId, 'outer.inner');
      const first = { run: runId, node: 'outer.inner', message: ' Skip the slow suite. ' };
      const recorded: SurfaceOutcome = {
        ok: true,
        result: {
          runId,
          workflowName: 'review',
          node: 'outer.inner',
          messageId: expect.any(String),
        },
      };
      expect(await call('runSteer', first)).toEqual(recorded);
      expect(
        await call('runSteer', {
          project: 'conformance',
          item,
          node: 'outer.inner',
          message: 'Then stop.',
        })
      ).toEqual(recorded);
      const sent = (text: string) => ({
        step: 'outer.inner',
        data: {
          state: 'requested',
          messageId: expect.any(String),
          attemptId: attempt.id,
          text,
          via: expect.any(String),
          by: { declared: expect.any(String) },
          byProof: expect.any(String),
          fromRun: null,
        },
      });
      expect(await messagesOf(runId)).toEqual([sent('Skip the slow suite.'), sent('Then stop.')]);
    });

    test('a step that is not running or takes no messages is refused, naming the steps that can', async () => {
      const runId = await runningRun();
      await startStep(runId, 'build');
      await startStep(runId, 'pi-step', { provider: 'pi', takesMessages: false });
      const ended = await startStep(runId, 'plan');
      await host.store.persistWorkflowEvent(
        serializeNodeStateRecord(finishNodeExecution(ended, { status: 'completed' }))
      );
      const steer = (node: string) => call('runSteer', { run: runId, node, message: 'm' });
      const steps = ['build'];
      expect(await steer('plan')).toEqual(refused('step_not_running', { steps }));
      expect(await steer('no-such-step')).toEqual(refused('step_not_running', { steps }));
      expect(await steer('pi-step')).toEqual(refused('step_takes_no_messages', { steps }));
      expect(await messagesOf(runId)).toEqual([]);
    });

    test('a run that is not running is refused, and nothing is recorded', async () => {
      const runId = await runningRun();
      await startStep(runId, 'build');
      await host.store.cancelWorkflowRun(runId);
      expect(await call('runSteer', { run: runId, node: 'build', message: 'm' })).toEqual(
        refused('not_running')
      );
      expect(await messagesOf(runId)).toEqual([]);
      expect(await call('runSteer', { run: 'no-such-run', node: 'build', message: 'm' })).toEqual(
        refused('unknown_run')
      );
    });

    test('a message with no text is refused', async () => {
      const runId = await runningRun();
      await startStep(runId, 'build');
      expect(await call('runSteer', { run: runId, node: 'build', message: '  ' })).toEqual(
        refused('input_invalid')
      );
    });

    test("a user who neither started the run nor is an admin is refused by the engine's own check", async () => {
      const { getDatabase } = await import('../db/connection');
      await getDatabase().query(
        "INSERT INTO remote_agent_users (id, role) VALUES ('steer-starter', 'member')"
      );
      const runId = await runningRun({ userId: 'steer-starter' });
      await startStep(runId, 'build');
      // The surfaces' callers are the operator, so the caller goes in at the entry every surface
      // shares, and the real `assertRunActionAllowed` decides.
      const steerAs = (userId: string) =>
        invokeOperation(
          operatorOperations.runSteer,
          host.deps,
          { run: runId, node: 'build', message: 'm' },
          { kind: 'user', userId },
          'conformance'
        );
      expect(await steerAs('steer-other')).toMatchObject({
        ok: false,
        refusal: { code: 'not_permitted' },
      });
      expect(await messagesOf(runId)).toEqual([]);
      expect(await steerAs('steer-starter')).toMatchObject({ ok: true });
    });
  });
}
