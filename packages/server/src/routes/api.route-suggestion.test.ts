// @archon-test-isolated
import { expect, spyOn, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import * as config from '@archon/core/config/route-learning';
import * as connection from '@archon/core/db/connection';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { recordRouteMiss, linkRouteMiss } from '@archon/core/db/route-misses';
import {
  registerRouteSuggestionRoutes,
  routeSuggestionResponseSchema,
} from './api.route-suggestion';
import { validationErrorHook } from './openapi-defaults';
import * as auth from './api-request-auth';

test.each(['route', 'agent'] as const)(
  'project chat can review and dismiss the %s suggestion with SQLite-generated IDs',
  async kind => {
    const enabled = spyOn(config, 'routeLearningEnabled').mockReturnValue(true);
    const db = new SqliteAdapter(':memory:');
    const getDb = spyOn(connection, 'getDatabase').mockReturnValue(db);
    const visibility = spyOn(auth, 'requireConversationVisibility').mockResolvedValue({
      kind: 'all',
    });
    try {
      const app = new OpenAPIHono({ defaultHook: validationErrorHook });
      registerRouteSuggestionRoutes(app);
      const project = await db.query<{ id: string }>(
        "INSERT INTO remote_agent_codebases(name, default_cwd) VALUES ('project','/repo') RETURNING id"
      );
      const codebaseId = project.rows[0]!.id;
      const chat = await db.query<{ id: string }>(
        "INSERT INTO remote_agent_conversations(codebase_id,platform_type,platform_conversation_id) VALUES ($1,'web','web-1') RETURNING id",
        [codebaseId]
      );
      const conversationId = chat.rows[0]!.id;
      for (let i = 0; i < 3; i++) {
        const missId = await recordRouteMiss({
          codebaseId,
          conversationId,
          label: 'draft release notes',
          turnId: String(i),
        });
        if (!missId) throw new Error('Expected a project miss');
        const steps = kind === 'route' ? ['release-notes'] : ['collect-changes', 'release-notes'];
        for (const workflow of steps) {
          const run = await db.query<{ id: string }>(
            "INSERT INTO remote_agent_workflow_runs(codebase_id,conversation_id,workflow_name,status,user_message) VALUES ($1,$2,$3,'completed','') RETURNING id",
            [codebaseId, conversationId, workflow]
          );
          const runId = run.rows[0]!.id;
          await linkRouteMiss({ codebaseId, conversationId, missId, runId });
          if (workflow === 'release-notes')
            await db.query(
              "INSERT INTO remote_agent_workflow_events(workflow_run_id,event_type,data) VALUES ($1,'approval_received',$2)",
              [runId, JSON.stringify({ decision: 'approved' })]
            );
        }
      }
      const path = '/api/codebases/' + codebaseId + '/route-suggestion';
      const response = await app.request(path);
      expect(response.status).toBe(200);
      const { suggestion } = routeSuggestionResponseSchema.parse(await response.json());
      if (!suggestion) throw new Error('Expected a routing suggestion');
      expect(suggestion.kind).toBe(kind);
      expect(suggestion.cases).toHaveLength(3);
      if (suggestion.kind === 'agent') {
        expect(suggestion.workflowNames).toEqual(['collect-changes', 'release-notes']);
        for (const entry of suggestion.cases) expect(entry.runIds).toHaveLength(2);
      }
      enabled.mockReturnValue(false);
      expect(await (await app.request(path)).json()).toEqual({ suggestion: null });
      enabled.mockReturnValue(true);
      const dismiss = () =>
        app.request(path + '/dismiss', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(suggestion),
        });
      visibility.mockResolvedValue({ error: new Response(null, { status: 401 }) });
      expect((await app.request(path)).status).toBe(401);
      expect((await dismiss()).status).toBe(401);
      visibility.mockResolvedValue({ kind: 'all' });
      expect((await dismiss()).status).toBe(200);
      expect(await (await app.request(path)).json()).toEqual({ suggestion: null });
    } finally {
      enabled.mockRestore();
      visibility.mockRestore();
      getDb.mockRestore();
      await db.close();
    }
  }
);
