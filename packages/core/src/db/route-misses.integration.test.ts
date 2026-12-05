// @archon-test-isolated
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import type { IDatabase } from './adapters/types';
import { PostgresAdapter } from './adapters/postgres';
import { SqliteAdapter } from './adapters/sqlite';

let db: IDatabase;
const connection = await import('./connection');
mock.module('./connection', () => ({ ...connection, getDatabase: () => db }));
const { recordRouteMiss, linkRouteMiss, getRouteSuggestion, dismissRouteSuggestion } = await import(
  './route-misses'
);

const pgUrl = process.env.ARCHON_TEST_PG_URL;
for (const backend of ['sqlite', 'postgres'] as const) {
  describe.skipIf(backend === 'postgres' && !pgUrl)(backend, () => {
    const databaseName = `archon_route_misses_${randomUUID().replaceAll('-', '')}`;
    let admin: Pool | undefined;
    beforeAll(async () => {
      if (backend === 'postgres' && pgUrl) {
        admin = new Pool({ connectionString: pgUrl });
        await admin.query(`CREATE DATABASE "${databaseName}"`);
        const url = new URL(pgUrl);
        url.pathname = `/${databaseName}`;
        db = new PostgresAdapter(url.toString());
      } else {
        db = new SqliteAdapter(':memory:');
      }
    });
    afterAll(async () => {
      await db.close();
      if (admin) {
        await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
        await admin.end();
      }
    });

    test('only visible, explicitly recovered and approved cases earn a suggestion', async () => {
      const codebaseId = randomUUID();
      const otherProject = randomUUID();
      const owner = { kind: 'owner', userId: randomUUID() } as const;
      const otherOwner = { kind: 'owner', userId: randomUUID() } as const;
      for (const user of [owner, otherOwner]) {
        await db.query('INSERT INTO remote_agent_users (id) VALUES ($1)', [user.userId]);
      }
      for (const id of [codebaseId, otherProject]) {
        await db.query(
          "INSERT INTO remote_agent_codebases (id,name,default_cwd) VALUES ($1,$2,'/repo')",
          [id, id]
        );
      }
      async function chat(userId: string): Promise<string> {
        const id = randomUUID();
        await db.query(
          "INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id, codebase_id, user_id) VALUES ($1,'web',$2,$3,$4)",
          [id, id, codebaseId, userId]
        );
        return id;
      }
      const conversationId = await chat(owner.userId);
      const otherChat = await chat(otherOwner.userId);
      const scope = { conversationId, codebaseId };
      const turn = { ...scope, turnId: randomUUID(), label: '  Draft  Release Notes ' };
      const missId = await recordRouteMiss(turn);
      if (!missId) throw new Error('Missing case');
      expect(await recordRouteMiss({ ...turn, label: 'different' })).toBe(missId);
      expect(await recordRouteMiss({ ...turn, codebaseId: otherProject })).toBeNull();
      async function run(parent: string, status = 'completed', room = parent): Promise<string> {
        const id = randomUUID();
        await db.query(
          `INSERT INTO remote_agent_workflow_runs (id, conversation_id, parent_conversation_id, codebase_id, workflow_name, status, user_message)
           VALUES ($1,$5,$2,$3,'release-notes',$4,'')`,
          [id, parent, codebaseId, status, room]
        );
        return id;
      }
      async function decide(runId: string, data: Record<string, unknown>): Promise<void> {
        await db.query(
          "INSERT INTO remote_agent_workflow_events (workflow_run_id,event_type,data) VALUES ($1,'approval_received',$2)",
          [runId, JSON.stringify(data)]
        );
      }
      async function addCase(parent = conversationId, status = 'completed'): Promise<string> {
        const miss = await recordRouteMiss({
          conversationId: parent,
          codebaseId,
          turnId: randomUUID(),
          label: 'draft release notes',
        });
        if (!miss) throw new Error('Missing case');
        const runId = await run(parent, status);
        expect(
          await linkRouteMiss({ conversationId: parent, codebaseId, missId: miss, runId })
        ).toBe(true);
        return runId;
      }
      const first = await run(conversationId, 'completed', await chat(owner.userId));
      expect(await linkRouteMiss({ ...scope, missId, runId: await run(otherChat) })).toBe(false);
      expect(await linkRouteMiss({ ...scope, missId, runId: first })).toBe(true);
      expect(await linkRouteMiss({ ...scope, missId, runId: first })).toBe(true);
      const secondMiss = await recordRouteMiss({ ...turn, turnId: randomUUID() });
      if (!secondMiss) throw new Error('Expected another miss');
      expect(await linkRouteMiss({ ...scope, missId: secondMiss, runId: first })).toBe(false);
      await decide(first, { decision: 'approved' });
      await decide(first, { decision: 'approved' });
      await decide(await addCase(), { decision: 'approved' });
      await decide(await addCase(otherChat), { decision: 'approved' });
      await decide(await addCase(conversationId, 'failed'), { decision: 'approved' });
      await decide(await addCase(), { decision: 'approved', gate: 'writeback' });
      await decide(await addCase(), { decision: 'approved', iteration: 1 });
      const failedVerdict = await addCase();
      await db.query(
        "UPDATE remote_agent_workflow_runs SET completed_outcome = 'failed' WHERE id = $1",
        [failedVerdict]
      );
      await decide(failedVerdict, { decision: 'approved' });
      const laterRejected = await addCase();
      await decide(laterRejected, { decision: 'approved' });
      await decide(laterRejected, { decision: 'rejected' });
      await decide(await run(conversationId), { decision: 'approved' }); // unrelated run
      const third = await addCase();
      expect(await getRouteSuggestion(codebaseId, owner)).toBeNull();
      await decide(third, { decision: 'approved' });
      const suggestion = await getRouteSuggestion(codebaseId, owner);
      if (suggestion?.kind !== 'route') throw new Error('Expected three recovered route cases');
      expect(suggestion.label).toBe('draft release notes');
      expect(suggestion.workflowName).toBe('release-notes');
      expect(suggestion.cases).toHaveLength(3);
      expect(suggestion.cases).toContainEqual({ missId, conversationId, runId: first });
      expect(await getRouteSuggestion(codebaseId, otherOwner)).toBeNull();
      await dismissRouteSuggestion(codebaseId, owner, suggestion);
      expect(await getRouteSuggestion(codebaseId, owner)).toBeNull();
      expect((await getRouteSuggestion(codebaseId, { kind: 'all' }))?.cases).toHaveLength(4);
      await decide(await addCase(), { decision: 'approved' });
      await dismissRouteSuggestion(codebaseId, owner, suggestion); // stale card
      expect((await getRouteSuggestion(codebaseId, owner))?.cases).toHaveLength(4);
    });
    test('a repeated sequence earns its own suggestion only after every step and the final approval', async () => {
      const codebaseId = randomUUID();
      const conversationId = randomUUID();
      const scope = { codebaseId, conversationId };
      const visibility = { kind: 'all' } as const;
      const label = 'publish a release';
      await db.query(
        "INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ($1, 'releases', '/r')",
        [codebaseId]
      );
      await db.query(
        "INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id, codebase_id) VALUES ($1,'cli',$2,$3)",
        [conversationId, conversationId, codebaseId]
      );
      async function spawn(workflowName: string): Promise<string> {
        const id = randomUUID();
        await db.query(
          `INSERT INTO remote_agent_workflow_runs (id, workflow_name, codebase_id, conversation_id, status, user_message)
                        VALUES ($1,$2,$3,$4,'completed','')`,
          [id, workflowName, codebaseId, conversationId]
        );
        return id;
      }
      async function miss(): Promise<string> {
        const id = await recordRouteMiss({ ...scope, turnId: randomUUID(), label });
        if (!id) throw new Error('Expected miss');
        return id;
      }
      async function step(missId: string, name: string): Promise<string> {
        const runId = await spawn(name);
        expect(await linkRouteMiss({ ...scope, missId, runId })).toBe(true);
        return runId;
      }
      async function approve(runId: string): Promise<void> {
        await db.query(
          `INSERT INTO remote_agent_workflow_events (workflow_run_id,event_type,data) VALUES ($1,'approval_received',$2)`,
          [runId, JSON.stringify({ decision: 'approved' })]
        );
      }
      async function current() {
        return getRouteSuggestion(codebaseId, visibility);
      }

      const oldMiss = await miss();
      const oldFirst = await spawn('prepare');
      // The original writer supplied only its first run, then later inserted
      // only miss_id and viewer when dismissing the suggestion.
      await db.query('UPDATE remote_agent_route_misses SET run_id = $1 WHERE id = $2', [
        oldFirst,
        oldMiss,
      ]);
      await approve(oldFirst);
      const second = await miss();
      const third = await miss();
      const secondFirst = await step(second, 'prepare');
      const thirdFirst = await step(third, 'prepare');
      await approve(secondFirst);
      await approve(thirdFirst);
      const single = await current();
      if (single?.kind !== 'route') throw new Error('Expected the original single-route pattern');
      for (const c of single.cases) {
        await db.query(
          "INSERT INTO remote_agent_route_miss_dismissals (miss_id, viewer) VALUES ($1,'all')",
          [c.missId]
        );
      }
      expect(await current()).toBeNull();

      const oldFinal = await step(oldMiss, 'publish');
      await approve(oldFinal);
      const secondFinal = await step(second, 'publish');
      await approve(secondFinal);
      const thirdFinal = await step(third, 'publish');
      expect(await current()).toBeNull(); // earlier approval never stands in for the final gate
      await approve(thirdFinal);
      await db.query("UPDATE remote_agent_workflow_runs SET status='running' WHERE id=$1", [
        secondFirst,
      ]);
      expect(await current()).toBeNull(); // a completed suffix cannot hide an unfinished input step
      await db.query("UPDATE remote_agent_workflow_runs SET status='completed' WHERE id=$1", [
        secondFirst,
      ]);

      const reversed = await miss();
      await step(reversed, 'publish');
      await approve(await step(reversed, 'prepare'));
      for (let i = 0; i < 3; i++) await approve(await step(await miss(), 'fallback'));
      const agent = await current();
      if (agent?.kind !== 'agent') throw new Error('Expected repeated sequence ahead of a route');
      expect(agent.workflowNames).toEqual(['prepare', 'publish']);
      expect(agent.cases).toHaveLength(3);
      expect(agent.cases).toContainEqual({
        missId: oldMiss,
        conversationId,
        runIds: [oldFirst, oldFinal],
      });
      await dismissRouteSuggestion(codebaseId, visibility, single);
      expect((await current())?.kind).toBe('agent'); // dismissal of the old route is stale

      const repeated = await Promise.all(
        [1, 2].map(() => linkRouteMiss({ ...scope, missId: second, runId: secondFinal }))
      );
      expect(repeated).toEqual([true, true]);
      expect((await current())?.cases).toHaveLength(3);
      await dismissRouteSuggestion(codebaseId, visibility, agent);
      expect((await current())?.kind).toBe('route');
      const fourth = await miss();
      await step(fourth, 'prepare');
      await approve(await step(fourth, 'publish'));
      await dismissRouteSuggestion(codebaseId, visibility, agent);
      expect((await current())?.cases).toHaveLength(4);
      // Removing an intermediate step must never shorten existing evidence.
      for (let i = 0; i < 2; i++) {
        const inspection = await miss();
        await step(inspection, 'prepare');
        await approve(await step(inspection, 'inspect'));
      }
      const extra = await step(fourth, 'inspect');
      await approve(extra);
      await db.query(
        'DELETE FROM remote_agent_workflow_runs WHERE id = (SELECT run_id FROM remote_agent_route_miss_followups WHERE miss_id=$1 AND position=2)',
        [fourth]
      );
      expect((await current())?.kind).toBe('route');
      const firstRead = await db.query<{ run_id: string }>(
        'SELECT run_id FROM remote_agent_route_misses WHERE id=$1',
        [oldMiss]
      );
      expect(firstRead.rows[0]?.run_id).toBe(oldFirst);
    });
  });
}
