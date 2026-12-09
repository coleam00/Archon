/**
 * Reads one install's attention queue through the API list route and prints its items as
 * JSON. Runs as its own process so ARCHON_HOME selects a scratch home and database before
 * anything opens them.
 *
 * Usage: bun attention-list-route.fixture.ts
 */
import { OpenAPIHono } from '@hono/zod-openapi';
import { attentionQueueSource } from '@archon/core/operations/attention-queue';
import {
  createSqlWorkflowOperations,
  createWorkflowHostStore,
} from '@archon/core/workflows/sql-host';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
import { registerRunAttentionRoutes } from '../routes/api.run-attention';

const app = new OpenAPIHono();
const operations = createSqlWorkflowOperations();
const queue = attentionQueueSource(createWorkflowStore(), createWorkflowHostStore().isolation);
registerRunAttentionRoutes(app, { queue, operations }, operations);
const body = (await (await app.request('/api/runs/attention')).json()) as { items: unknown[] };
console.log(JSON.stringify(body.items));
