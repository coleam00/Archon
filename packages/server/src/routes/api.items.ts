/**
 * GET /api/items: read one item, its runs, open questions, and answers with rulings
 * (`readItem`). GET /api/items/window: a page of the project's items with a run started in
 * a window, or all of them (`readItemWindow`). POST /api/items/ends ends an item. Rulings are
 * operator operations, served from the table (`/api/ruling/record`, `/api/ruling/withdraw`).
 */
import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import * as codebaseDb from '@archon/core/db/codebases';
import * as userDb from '@archon/core/db/users';
import {
  attentionQueueSource,
  resolveAttentionProject,
} from '@archon/core/operations/attention-queue';
import { recordItemEnd } from '@archon/core/operations/item-ends';
import { adminMay, type RunActor } from '@archon/core/operations/run-authorization';
import { createWorkflowHostStore } from '@archon/core/workflows/sql-host';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
import { readItem, windowItemSchema } from '@archon/workflows/item-read';
import {
  ItemWindowQueryError,
  itemWindowSchema,
  readItemWindow,
} from '@archon/workflows/item-window';
import {
  ItemEndNotFoundError,
  ItemEndRefusedError,
  ItemEndUnattributedError,
} from '@archon/workflows/schemas/item-end';
import type { Context } from 'hono';
import { resolveRunActor } from './api-request-auth';
import {
  apiError,
  getLog,
  getValidatedBody,
  getValidatedQuery,
  jsonError,
  openApiRouteRegistrar,
} from './api-route-kit';
import {
  itemReadQuerySchema,
  itemReadResponseSchema,
  itemWindowQuerySchema,
  itemEndRefusedResponseSchema,
  itemEndResponseSchema,
  recordItemEndBodySchema,
} from './schemas/workflow.schemas';

/** GET /api/items/window response: a page of items, as `archon workflow items --json`. */
// A listed item is its own component, so a client names it apart from the read of one item.
const itemWindowResponseSchema = itemWindowSchema
  .extend({ items: z.array(windowItemSchema.meta({ id: 'WindowItem' })) })
  .meta({ id: 'ItemWindow' });

const getItemRoute = createRoute({
  method: 'get',
  path: '/api/items',
  tags: ['Workflows'],
  summary: 'Read an item: its runs, open questions and answers, oldest first',
  request: { query: itemReadQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: itemReadResponseSchema } },
      description: 'The item',
    },
    400: jsonError('Bad request'),
    404: jsonError('No item under that key in the project'),
    500: jsonError('Server error'),
  },
});

const getItemWindowRoute = createRoute({
  method: 'get',
  path: '/api/items/window',
  tags: ['Workflows'],
  summary:
    "A page of a project's items with a run started in a window, each read without usage coverage",
  request: { query: itemWindowQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: itemWindowResponseSchema } },
      description: 'The page, with the cursor of the next one',
    },
    400: jsonError('Bad request, an unknown project, or a window or cursor that does not resolve'),
    500: jsonError('Server error'),
  },
});

const recordEndRoute = createRoute({
  method: 'post',
  path: '/api/items/ends',
  tags: ['Workflows'],
  summary: 'End an item: nothing more will happen on it, so it rests until a new run or start',
  request: {
    body: { content: { 'application/json': { schema: recordItemEndBodySchema } } },
  },
  responses: {
    201: {
      content: { 'application/json': { schema: itemEndResponseSchema } },
      description: 'The end as recorded',
    },
    400: jsonError('Bad request, an unknown project, or an operator request with no `as`'),
    403: jsonError('Only the operator or an admin may end an item'),
    404: jsonError('No item under that key in the project'),
    409: {
      content: { 'application/json': { schema: itemEndRefusedResponseSchema } },
      description: 'Something on the item is still active or waiting; the blocker names it',
    },
    500: jsonError('Server error'),
  },
});

/**
 * Who ends an item, or undefined when the caller may not: the operator or an admin, as for
 * anything with no starter (`adminMay`), since an end changes how every reader sees an item
 * other users' runs are on. `as` names only the operator; a request that carries a user keeps
 * the user, as an answer does.
 */
async function endActor(c: Context, as: string | undefined): Promise<RunActor | undefined> {
  const requester = await resolveRunActor(c);
  if (!(await adminMay(requester, async userId => (await userDb.getUserById(userId))?.role)))
    return undefined;
  return requester.kind === 'operator' && as !== undefined
    ? { ...requester, declared: as }
    : requester;
}

/**
 * The key of the project a request names, or the resolver's refusal (no such project, an
 * ambiguous name), which is the caller's 400. Reading the codebases can still throw, a 500.
 */
async function projectKeyOf(spec: string): Promise<{ key: string } | { refusal: string }> {
  const codebases = await codebaseDb.listCodebases();
  try {
    return {
      key: (await resolveAttentionProject({ listCodebases: async () => codebases }, spec)).key,
    };
  } catch (refusal) {
    return { refusal: (refusal as Error).message };
  }
}

export function registerItemRoutes(app: OpenAPIHono): void {
  const registerOpenApiRoute = openApiRouteRegistrar(app);
  const source = attentionQueueSource(createWorkflowStore(), createWorkflowHostStore().isolation);

  registerOpenApiRoute(getItemRoute, async c => {
    const query = getValidatedQuery(c, itemReadQuerySchema);
    try {
      const project = await projectKeyOf(query.project);
      if ('refusal' in project) return apiError(c, 400, project.refusal);
      const projectKey = project.key;
      const read = await readItem(source, projectKey, query.key);
      if (read === null) return apiError(c, 404, `No item '${query.key}' in project ${projectKey}`);
      return c.json(read);
    } catch (error) {
      getLog().error({ err: error }, 'api.item_read_failed');
      return apiError(c, 500, 'Failed to read the item');
    }
  });

  registerOpenApiRoute(getItemWindowRoute, async c => {
    const { project: spec, all, ...query } = getValidatedQuery(c, itemWindowQuerySchema);
    try {
      const project = await projectKeyOf(spec);
      if ('refusal' in project) return apiError(c, 400, project.refusal);
      return c.json(await readItemWindow(source, project.key, { ...query, all: all === 'true' }));
    } catch (error) {
      if (error instanceof ItemWindowQueryError) return apiError(c, 400, error.message);
      getLog().error({ err: error }, 'api.item_window_read_failed');
      return apiError(c, 500, 'Failed to read the items');
    }
  });

  registerOpenApiRoute(recordEndRoute, async c => {
    const body = getValidatedBody(c, recordItemEndBodySchema);
    try {
      const actor = await endActor(c, body.as);
      if (actor === undefined)
        return apiError(
          c,
          403,
          'Only the operator or an admin can end an item. An operator can grant admin with `archon user role <user-id> admin`.'
        );
      const project = await projectKeyOf(body.project);
      if ('refusal' in project) return apiError(c, 400, project.refusal);
      const end = await recordItemEnd(
        source.store,
        { projectKey: project.key, key: body.key, reason: body.reason },
        actor,
        'api'
      );
      return c.json(end, 201);
    } catch (error) {
      if (error instanceof ItemEndUnattributedError) return apiError(c, 400, error.message);
      if (error instanceof ItemEndNotFoundError) return apiError(c, 404, error.message);
      if (error instanceof ItemEndRefusedError)
        return c.json({ error: error.message, blocker: error.blocker }, 409);
      // No log line repeats the reason.
      getLog().error({ err: error }, 'api.item_end_record_failed');
      return apiError(c, 500, 'Failed to end the item');
    }
  });
}
