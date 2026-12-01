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
      expect(await linkRouteMiss({ ...scope, missId, runId: await run(conversationId) })).toBe(
        false
      );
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
      if (!suggestion) throw new Error('Expected three recovered cases');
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
  });
}
