/**
 * The end-turn operation's conformance fixtures: every surface (core called directly, the CLI,
 * HTTP, chat tools) runs them through its own transport, from `runOperatorConformance`, and
 * must return the same result, or the same refusal, for the same input.
 */
import { describe, expect, test } from 'bun:test';
import { END_TURN_REQUEST_METADATA_KEY } from '@archon/workflows/end-turn-request';
import { TOOL_CALL_ATTENTION_METADATA_KEY } from '@archon/workflows/schemas/workflow-run';
import type { RunEndTurnRefusal } from './end-turn';
import { invokeOperation } from './operation';
import type { ConformanceHost, SurfaceOutcome } from './operation.conformance';
import { operatorOperations } from './operator-operations';
import { RunActionForbiddenError } from './run-authorization';

const stall = (nodeId: string, toolCallId: string) => ({
  streamId: `stream-${nodeId}`,
  nodeId,
  provider: 'codex',
  toolCallId,
  name: 'bash',
  startedAt: '2026-01-01T00:00:00.000Z',
  lastProgressAt: '2026-01-01T00:00:00.000Z',
  raisedAt: '2026-01-01T00:30:00.000Z',
  thresholdMs: 1_800_000,
});

/** The end-turn operation's fixtures, over the install `host` opens. */
export function runEndTurnConformance(host: ConformanceHost): void {
  describe('run end-turn', () => {
    const { call } = host;

    let items = 0;
    const newItem = (): string => {
      items += 1;
      return `end-turn-${String(items)}`;
    };

    /** A running run no process owns, with `stalls` recorded as its stalled calls. */
    async function runningRun(
      stalls: ReturnType<typeof stall>[],
      fields: { item?: string; userId?: string } = {}
    ): Promise<string> {
      const run = await host.store.createWorkflowRun({
        workflow_name: 'review',
        user_message: '',
        codebase_id: host.codebaseId,
        ...(fields.item === undefined ? {} : { item_key: fields.item }),
        ...(fields.userId === undefined ? {} : { origin: { userId: fields.userId } }),
      });
      await host.store.claimPendingWorkflowRun(run.id);
      if (stalls.length > 0)
        await host.store.updateWorkflowRunMetadataIfRunning(run.id, {
          [TOOL_CALL_ATTENTION_METADATA_KEY]: stalls,
        });
      return run.id;
    }

    async function requestOf(runId: string): Promise<unknown> {
      return (await host.store.getWorkflowRun(runId))?.metadata[END_TURN_REQUEST_METADATA_KEY];
    }

    // The message is prose for whoever reads it, so only its presence is compared.
    const refused = (code: RunEndTurnRefusal['code'], fields: object = {}): SurfaceOutcome => ({
      ok: false,
      refusal: { code, message: expect.any(String), ...fields } as RunEndTurnRefusal,
    });

    const identity = ({ streamId, toolCallId, raisedAt }: ReturnType<typeof stall>) => ({
      streamId,
      toolCallId,
      raisedAt,
    });

    test("a running run's stalled turns are requested ended, naming each node once", async () => {
      const stalls = [stall('review', 'a'), stall('review', 'b'), stall('build', 'c')];
      const runId = await runningRun(stalls);
      expect(await call('runEndTurn', { run: runId })).toEqual({
        ok: true,
        result: { runs: [{ runId, workflowName: 'review', nodes: ['review', 'build'] }] },
      });
      expect(await requestOf(runId)).toEqual({ stalls: stalls.map(identity) });
      expect((await host.store.getWorkflowRun(runId))?.status).toBe('running');
    });

    test("an item's one running run with a stalled turn is named by the item", async () => {
      const item = newItem();
      const stalls = [stall('review', 'a')];
      const runId = await runningRun(stalls, { item });
      expect(await call('runEndTurn', { project: 'conformance', item })).toEqual({
        ok: true,
        result: { runs: [{ runId, workflowName: 'review', nodes: ['review'] }] },
      });
    });

    test('a confirmation holds only while it names exactly the stalls the run has', async () => {
      const stalls = [stall('review', 'a'), stall('review', 'b')];
      const runId = await runningRun(stalls);
      expect(
        await call('runEndTurn', { run: runId, stalls: [identity(stall('review', 'a'))] })
      ).toEqual(refused('stalls_changed'));
      expect(await requestOf(runId)).toBeUndefined();
      expect(await call('runEndTurn', { run: runId, stalls: stalls.map(identity) })).toMatchObject({
        ok: true,
      });
    });

    test('a run with nothing stalled, or not running, records nothing', async () => {
      const calm = await runningRun([]);
      expect(await call('runEndTurn', { run: calm })).toEqual(refused('nothing_stalled'));
      expect(await requestOf(calm)).toBeUndefined();
      const { id: pending } = await host.store.createWorkflowRun({
        workflow_name: 'review',
        user_message: '',
        codebase_id: host.codebaseId,
      });
      expect(await call('runEndTurn', { run: pending })).toEqual(refused('not_running'));
      const item = newItem();
      await runningRun([], { item });
      expect(await call('runEndTurn', { project: 'conformance', item })).toEqual(
        refused('no_run', { runs: [expect.objectContaining({ status: 'running' })] })
      );
    });

    test("a user who neither started the run nor is an admin is refused by the engine's own check", async () => {
      const { getDatabase } = await import('../db/connection');
      await getDatabase().query(
        "INSERT INTO remote_agent_users (id, role) VALUES ('end-turn-starter', 'member')"
      );
      const runId = await runningRun([stall('review', 'a')], { userId: 'end-turn-starter' });
      // The surfaces' callers are the operator, so the caller goes in at the entry every surface
      // shares, and the real `assertRunActionAllowed` decides.
      const endTurnAs = (userId: string) =>
        invokeOperation(
          operatorOperations.runEndTurn,
          host.deps,
          { run: runId },
          { kind: 'user', userId },
          'conformance'
        );
      expect(await endTurnAs('end-turn-other')).toEqual({
        ok: false,
        refusal: {
          code: 'not_permitted',
          message: expect.stringContaining(
            'Only the user who started this run or an admin can end a stalled turn on it.'
          ),
        },
      });
      expect(await requestOf(runId)).toBeUndefined();
      expect(await endTurnAs('end-turn-starter')).toMatchObject({ ok: true });
    });

    test('a caller the run refuses is refused not_permitted, and nothing is recorded', async () => {
      const runId = await runningRun([stall('review', 'a')]);
      const operations = host.deps.operations;
      const allowed = operations.assertRunActionAllowed;
      // Every surface's caller is the operator; this run's rule refuses whoever asks.
      operations.assertRunActionAllowed = async () => {
        throw new RunActionForbiddenError('end_turn', 'someone-else');
      };
      try {
        expect(await call('runEndTurn', { run: runId })).toEqual(refused('not_permitted'));
      } finally {
        operations.assertRunActionAllowed = allowed;
      }
      expect(await requestOf(runId)).toBeUndefined();
    });

    test('a target that names nothing, or an input that is no target, is refused', async () => {
      expect(await call('runEndTurn', { run: 'no-such-run' })).toEqual(refused('unknown_run'));
      expect(await call('runEndTurn', { project: 'conformance', item: 'x', all: true })).toEqual(
        refused('input_invalid')
      );
      expect(await call('runEndTurn', { run: 'x', stalls: [] })).toEqual(refused('input_invalid'));
    });
  });
}
