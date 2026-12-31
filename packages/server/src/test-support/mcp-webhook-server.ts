/**
 * A server process of its own for `mcp-webhooks-restart.integration.test.ts`, which kills it:
 * the API gate and `/mcp` over the SQL store of the home it is given. Sends its parent its port. Webhooks
 * go to the listener `WEBHOOK_LISTENER` names, whatever callback the client gave, since the real
 * sender refuses this machine.
 */
import { OpenAPIHono } from '@hono/zod-openapi';
import { operatorDepsWith } from '@archon/core/test/operator-deps';
import { createWorkflowHostStore } from '@archon/core/workflows/sql-host';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
import { registerMcpRoute } from '../mcp/mcp-route';
import { registerApiGate } from '../routes/api-gate';
import { storeQueue } from './store-attention';

const listener = process.env.WEBHOOK_LISTENER ?? '';
const store = createWorkflowStore();
const app = new OpenAPIHono();
registerApiGate(app);
registerMcpRoute(
  app,
  operatorDepsWith({
    queue: storeQueue(store),
    runTargets: { store, codebases: createWorkflowHostStore().codebases },
  }),
  async ({ url, headers, body, signal }) => {
    const response = await fetch(listener, {
      method: 'POST',
      headers: { ...headers, 'x-callback': url },
      body,
      signal,
    });
    return { status: response.status, body: await response.text() };
  }
);
const server = Bun.serve({ port: 0, hostname: '127.0.0.1', idleTimeout: 0, fetch: app.fetch });
process.send?.(server.port);
