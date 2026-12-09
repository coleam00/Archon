/**
 * The attention operations over HTTP: one route per operation in the core table, each
 * validating the operation's input schema, calling its `run`, and answering with its result
 * or its refusal. This module owns only the transport: the route of each operation and the
 * status of each refusal code.
 */
import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { AttentionItemDeps } from '@archon/core/operations/attention-items';
import {
  attentionOperations,
  attentionRefusalSchema,
  type AttentionOperation,
  type AttentionOperationName,
  type AttentionRefusalCode,
} from '@archon/core/operations/attention-operations';
import { resolveRunActor } from './api-request-auth';
import {
  apiError,
  getLog,
  getValidatedBody,
  getValidatedQuery,
  jsonError,
  openApiRouteRegistrar,
} from './api-route-kit';

/**
 * The status of each refusal: 404 when nothing the caller may see has the ref, 409 when the
 * item's state refuses the request (it closed, moved, takes no answer or was answered), 400
 * when the request itself does not fit the item.
 */
export const ATTENTION_REFUSAL_STATUS = {
  unknown_ref: 404,
  item_closed: 409,
  item_moved: 409,
  takes_no_answer: 409,
  not_withdrawable: 409,
  already_answered: 409,
  answer_invalid: 400,
} as const satisfies Record<AttentionRefusalCode, 400 | 404 | 409>;

type RefusalStatus = (typeof ATTENTION_REFUSAL_STATUS)[AttentionRefusalCode];

/** A refused attention operation: `error` is the refusal's message, `refusal` what to branch on. */
export const attentionRefusalErrorSchema = z
  .object({
    error: z.string(),
    refusal: attentionRefusalSchema.meta({ id: 'AttentionRefusal' }),
  })
  .openapi('AttentionRefusalError');

const STATUS_TEXT: Record<RefusalStatus, string> = {
  400: 'The request does not fit the item',
  404: 'Nothing the caller may see has this ref',
  409: 'The item closed, moved, takes no answer, or was answered differently',
};

/** How one operation reads as a route. */
interface AttentionRoute {
  method: 'get' | 'post';
  path: string;
  summary: string;
  /** The OpenAPI component name of the operation's input and result. */
  names: { input: string; result: string };
}

/**
 * The route of every attention operation. Typed over the whole table, so an operation with
 * no route fails the type-check here.
 */
export const ATTENTION_OPERATION_ROUTES = {
  get: {
    method: 'get',
    path: '/api/attention/item',
    summary: 'Read the open attention item a ref names',
    names: { input: 'GetAttentionItemQuery', result: 'GetAttentionItemResponse' },
  },
  answer: {
    method: 'post',
    path: '/api/attention/answer',
    summary: 'Answer an attention queue item by its ref',
    names: { input: 'AnswerAttentionItemBody', result: 'AnswerAttentionItemResponse' },
  },
  withdraw: {
    method: 'post',
    path: '/api/attention/withdraw',
    summary: 'Withdraw an ask, or the open waits, a completed run left, by its ref',
    names: { input: 'WithdrawAttentionItemBody', result: 'WithdrawAttentionItemResponse' },
  },
} as const satisfies Record<AttentionOperationName, AttentionRoute>;

function registerOperation<Input, Result, Code extends AttentionRefusalCode>(
  app: OpenAPIHono,
  deps: AttentionItemDeps,
  operation: AttentionOperation<string, Input, Result, Code>,
  route: AttentionRoute
): void {
  const input = operation.input.meta({ id: route.names.input });
  // A query is a flat object of strings; an operation read by GET must take one.
  if (route.method === 'get' && !(input instanceof z.ZodObject))
    throw new Error(`Attention operation ${operation.name} is read by GET but takes no object`);
  const statuses: RefusalStatus[] = [
    ...new Set(operation.refusals.map(code => ATTENTION_REFUSAL_STATUS[code])),
  ];
  const refused = Object.fromEntries(
    statuses.map(status => [
      status,
      {
        content: { 'application/json': { schema: attentionRefusalErrorSchema } },
        description: STATUS_TEXT[status],
      },
    ])
  );
  const definition = createRoute({
    method: route.method,
    path: route.path,
    tags: ['Workflows'],
    summary: route.summary,
    request:
      input instanceof z.ZodObject && route.method === 'get'
        ? { query: input }
        : { body: { content: { 'application/json': { schema: input } } } },
    responses: {
      200: {
        content: {
          'application/json': {
            schema: operation.result.meta({ id: route.names.result }),
          },
        },
        description: 'Done, or nothing changed because it already was',
      },
      ...refused,
      // Input the schema refuses, before the operation runs.
      ...(statuses.includes(400) ? {} : { 400: jsonError('Bad request') }),
      500: jsonError('Server error'),
    },
  });
  openApiRouteRegistrar(app)(definition, async (c: Context) => {
    const valid =
      route.method === 'get'
        ? getValidatedQuery(c, operation.input)
        : getValidatedBody(c, operation.input);
    try {
      const actor = await resolveRunActor(c);
      const outcome = await operation.run(deps, valid, actor, 'api');
      if (outcome.ok) return c.json(outcome.result, 200);
      const { refusal } = outcome;
      return c.json({ error: refusal.message, refusal }, ATTENTION_REFUSAL_STATUS[refusal.code]);
    } catch (error) {
      getLog().error({ err: error, operation: operation.name }, 'api.attention_operation_failed');
      return apiError(c, 500, `Failed to ${operation.name} the attention item`);
    }
  });
}

/**
 * GET /api/attention/item, POST /api/attention/answer and POST /api/attention/withdraw: the
 * attention operations, through the same table the CLI and the chat tool call.
 */
export function registerAttentionOperationRoutes(app: OpenAPIHono, deps: AttentionItemDeps): void {
  registerOperation(app, deps, attentionOperations.get, ATTENTION_OPERATION_ROUTES.get);
  registerOperation(app, deps, attentionOperations.answer, ATTENTION_OPERATION_ROUTES.answer);
  registerOperation(app, deps, attentionOperations.withdraw, ATTENTION_OPERATION_ROUTES.withdraw);
}
