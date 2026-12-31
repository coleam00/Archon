/**
 * Conformance for reads of runs and saved node sessions on the SQL stores, run by the SQLite and
 * PostgreSQL integration tests. It holds what the shared suite's port does not offer: the REST
 * run list (`listWorkflowRuns` here is not the store's method of that name), rows no write
 * makes, a run deleted between two queries, and a query the database refuses.
 */
import { expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { rootLogger, setLogSink } from '@archon/paths';
import {
  CONFORMANCE_CODEBASE_ID,
  CONFORMANCE_CONVERSATION_ID,
} from '@archon/workflows/store-conformance';
import type { IDatabase } from './adapters/types';
import { getDatabaseType } from './connection';
import type { Harness } from './item-asks.conformance';
import { listDashboardRuns, listWorkflowRuns } from './workflow-run-lists';
import {
  getActiveWorkflowRun,
  getRunByIsolationEnvId,
  getRunIdsByIsolationEnvId,
} from './workflow-run-reads';
import { WorkflowStatusReadError } from './workflow-run-status';

const RUNS = 'remote_agent_workflow_runs';
const NODE_SESSIONS = 'remote_agent_workflow_node_sessions';
const RUN_SESSIONS = 'remote_agent_workflow_run_node_sessions';

type CreateInput = Partial<Parameters<Harness['store']['createWorkflowRun']>[0]>;

async function createRun({ store }: Harness, input: CreateInput = {}): Promise<string> {
  return (await store.createWorkflowRun({ workflow_name: 'read', user_message: '', ...input })).id;
}

/** A query that runs as asked and deletes run `id` before its result is returned. */
function deletingAfter(query: IDatabase['query'], id: string): IDatabase['query'] {
  return async <T>(sql: string, params?: unknown[]) => {
    const result = await query<T>(sql, params);
    await query(`DELETE FROM ${RUNS} WHERE id = $1`, [id]);
    return result;
  };
}

function onHarness(
  makeHarness: () => Promise<Harness>,
  name: string,
  check: (harness: Harness) => Promise<void>
): void {
  test(name, async () => {
    const harness = await makeHarness();
    try {
      await check(harness);
    } finally {
      await harness.close();
    }
  });
}

export function describeSqlRunReadConformance(makeHarness: () => Promise<Harness>): void {
  onHarness(
    makeHarness,
    'the REST run list returns only the runs its filters name, newest first',
    async harness => {
      const { db, store } = harness;
      const userId = randomUUID();
      await db.query('INSERT INTO remote_agent_users (id) VALUES ($1)', [userId]);
      const started = async (hour: number, input: CreateInput, live = false): Promise<string> => {
        const id = await createRun(harness, input);
        if (live) await store.claimPendingWorkflowRun(id);
        await harness.backdate(id, { started_at: new Date(Date.UTC(2026, 0, 1, hour)) });
        return id;
      };
      const inProject = { codebase_id: CONFORMANCE_CODEBASE_ID };
      const inChat = { conversationId: CONFORMANCE_CONVERSATION_ID };
      // Created out of start order, so only the sort puts them in it.
      const chat = await started(2, { origin: inChat });
      const failed = await started(1, {});
      await store.failWorkflowRun(failed, 'boom');
      const full = await started(5, { ...inProject, origin: { ...inChat, userId } }, true);
      const project = await started(3, inProject);
      const bare = await started(4, {}, true);

      const inScope = {
        codebaseId: CONFORMANCE_CODEBASE_ID,
        conversationId: CONFORMANCE_CONVERSATION_ID,
        userId,
      };
      const cases: [Parameters<typeof listWorkflowRuns>[0], string[]][] = [
        [undefined, [full, bare, project, chat, failed]],
        [{ status: 'running' }, [full, bare]],
        [{ status: ['pending', 'failed'] }, [project, chat, failed]],
        [{ status: [] }, [full, bare, project, chat, failed]],
        [{ codebaseId: CONFORMANCE_CODEBASE_ID }, [full, project]],
        [{ conversationId: CONFORMANCE_CONVERSATION_ID }, [full, chat]],
        [{ userId }, [full]],
        [{ status: 'pending', codebaseId: CONFORMANCE_CODEBASE_ID }, [project]],
        [{ limit: 2 }, [full, bare]],
        [{ ...inScope, status: 'running' }, [full]],
        [{ ...inScope, status: 'pending' }, []],
      ];
      for (const [filter, expected] of cases)
        expect((await listWorkflowRuns(filter)).map(run => run.id)).toEqual(expected);
    }
  );

  onHarness(makeHarness, 'ancestry stops on cyclic parents', async harness => {
    const parent = await createRun(harness);
    const child = await createRun(harness, { parent_run_id: parent });
    const setParent = (id: string, parentId: string) =>
      harness.db.query(`UPDATE ${RUNS} SET parent_run_id = $1 WHERE id = $2`, [parentId, id]);
    const ancestry = async () => (await harness.store.getRunAncestry(child)).map(({ id }) => id);
    await setParent(parent, child);
    expect(await ancestry()).toEqual([parent]);
    await setParent(child, child);
    expect(await ancestry()).toEqual([]);
  });

  onHarness(
    makeHarness,
    'ancestry ends when the parent is deleted between two reads',
    async harness => {
      const { db, store } = harness;
      const parent = await createRun(harness);
      const child = await createRun(harness, { parent_run_id: parent });
      const query = db.query.bind(db);
      const spy = spyOn(db, 'query').mockImplementationOnce(deletingAfter(query, parent));
      try {
        expect(await store.getRunAncestry(child)).toEqual([]);
      } finally {
        spy.mockRestore();
      }
      expect(await store.getWorkflowRun(parent)).toBeNull();
    }
  );

  onHarness(
    makeHarness,
    'an unsupported status in the counts names a run the filter matches, or none when it is gone',
    async harness => {
      const { db } = harness;
      const storedStatus = 'unexpected';
      await createRun(harness);
      const inProject = await createRun(harness, { codebase_id: CONFORMANCE_CODEBASE_ID });
      await db.query(`UPDATE ${RUNS} SET status = $1`, [storedStatus]);
      const refusal = () =>
        listDashboardRuns({ codebaseId: CONFORMANCE_CODEBASE_ID, limit: 0 }).catch(
          (error: unknown) => error
        );
      const named = await refusal();
      expect(named).toBeInstanceOf(WorkflowStatusReadError);
      expect(named).toMatchObject({ workflowRunId: inProject, storedStatus });

      const query = db.query.bind(db);
      // The page, then the counts: the run is gone when the third query looks for its id.
      const spy = spyOn(db, 'query')
        .mockImplementationOnce(query)
        .mockImplementationOnce(deletingAfter(query, inProject));
      try {
        const unnamed = await refusal();
        expect(unnamed).toBeInstanceOf(WorkflowStatusReadError);
        expect(unnamed).toMatchObject({ workflowRunId: null, storedStatus });
      } finally {
        spy.mockRestore();
      }
    }
  );

  onHarness(
    makeHarness,
    'a batch read that meets a malformed origin rejects and keeps its text out of the log',
    async harness => {
      const { db, store } = harness;
      const healthy = await createRun(harness);
      const malformed = await createRun(harness);
      const logs: string[] = [];
      const previousLevel = rootLogger.level;
      rootLogger.level = 'error';
      setLogSink(line => logs.push(line));
      try {
        for (const origin of [
          '{"conversationId":7,"note":"PRIVATE_ORIGIN"}',
          // JSONB holds no malformed text.
          ...(getDatabaseType() === 'sqlite' ? ['PRIVATE_ORIGIN'] : []),
        ]) {
          await db.query(`UPDATE ${RUNS} SET origin = $1 WHERE id = $2`, [origin, malformed]);
          logs.length = 0;
          await expect(store.getWorkflowRunsByIds([malformed, healthy])).rejects.toThrow();
          expect(logs.map(line => JSON.parse(line))).toEqual([
            expect.objectContaining({
              msg: 'db.workflow_runs_by_ids_failed',
              errorName: expect.any(String),
              count: 2,
            }),
          ]);
          expect(logs.join('')).not.toContain('PRIVATE_ORIGIN');
        }
      } finally {
        setLogSink(undefined);
        rootLogger.level = previousLevel;
      }
    }
  );
}

/** Renames tables away, so on PostgreSQL it needs a database of its own. */
export function describeSqlRunReadFailureConformance(makeHarness: () => Promise<Harness>): void {
  onHarness(
    makeHarness,
    'a failed query is reported by every run and session call, never read as no rows',
    async ({ db, store }) => {
      for (const table of [RUNS, NODE_SESSIONS, RUN_SESSIONS])
        await db.query(`ALTER TABLE ${table} RENAME TO ${table}_away`);
      const id = randomUUID();
      const key = {
        workflow_name: 'read',
        scope_key: 'scope',
        node_id: 'node',
        provider: 'claude',
      };
      const session = { provider: 'claude', provider_session_id: 'session' };
      // Each call, the table it misses, and what the call says it was doing, where it says so.
      const calls: [string, () => Promise<unknown>, string?][] = [
        [RUNS, () => store.getWorkflowRun(id), 'Failed to get workflow run: '],
        [RUNS, () => store.getWorkflowRunsByIds([id]), 'Failed to get workflow runs by id: '],
        [RUNS, () => store.getWorkflowRunForAttention(id)],
        [RUNS, () => store.getWorkflowRunStatus(id), 'Failed to get workflow run status: '],
        [RUNS, () => getRunByIsolationEnvId(id), 'Failed to look up run for isolation env '],
        [RUNS, () => getRunIdsByIsolationEnvId(id)],
        [
          RUNS,
          () => store.findWorkflowRunsByIdPrefix('abc', CONFORMANCE_CODEBASE_ID),
          'Failed to find workflow runs by id prefix: ',
        ],
        [RUNS, () => getActiveWorkflowRun(id), 'Failed to get active workflow run: '],
        [RUNS, () => store.findChildRuns(id), 'Failed to find child workflow runs: '],
        [RUNS, () => store.getRunAncestry(id), 'Failed to get workflow run: '],
        [RUNS, () => listDashboardRuns(), 'Failed to list dashboard runs: '],
        [RUNS, () => listWorkflowRuns(), 'Failed to list workflow runs: '],
        [RUNS, () => store.findAdoptingRuns(id), 'Failed to find adopting runs: '],
        [RUNS, () => store.listRuns({ limit: 1 })],
        [RUNS, () => store.countRuns({})],
        [RUNS, () => store.listOpenRunCandidates({})],
        [NODE_SESSIONS, () => store.listWorkflowNodeSessions(key)],
        [
          NODE_SESSIONS,
          () =>
            store.upsertWorkflowNodeSession({
              ...key,
              ...session,
              model: null,
              last_run_id: null,
            }),
        ],
        [NODE_SESSIONS, () => store.deleteWorkflowNodeSessions(key)],
        [RUN_SESSIONS, () => store.listWorkflowRunNodeSessions(id)],
        [
          RUN_SESSIONS,
          () =>
            store.upsertWorkflowRunNodeSession({
              ...session,
              workflow_run_id: id,
              node_id: 'node',
            }),
        ],
      ];
      for (const [table, call, doing = ''] of calls) {
        const failure = call();
        await expect(failure, call.toString()).rejects.toThrow(table);
        await expect(failure).rejects.toThrow(doing);
      }
    }
  );
}
