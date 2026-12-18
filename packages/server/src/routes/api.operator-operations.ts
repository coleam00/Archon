/**
 * The operator operations over HTTP: one route per entry of the core operator table, at the
 * entry's own HTTP address, each resolving the caller, invoking the operation (which checks
 * who may, then parses the input, then runs), and answering with its result or its refusal.
 * This module owns only the transport: answering with each refusal kind's status
 * (`REFUSAL_KIND_STATUS`), and the OpenAPI each entry's schemas describe.
 */
import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import {
  depsOf,
  invokeOperation,
  operationNames,
  type AnyOperation,
  type DepsOf,
  type OperationTable,
  type Refusal,
  type RefusalSet,
  type TableDeps,
} from '@archon/core/operations/operation';
import { operatorOperations, type OperatorDeps } from '@archon/core/operations/operator-operations';
import { UserLookupFailedError } from '@archon/core/operations/run-authorization';
import { resolveRunActor } from './api-request-auth';
import {
  apiError,
  getLog,
  jsonError,
  REFUSAL_KIND_STATUS,
  type RefusalStatus,
} from './api-route-kit';
import { errorSchema as errorResponseSchema } from './schemas/common.schemas';

/** The status a refusal of `operation` with `code` answers with. */
function refusalStatus(operation: AnyOperation, code: string): RefusalStatus {
  return REFUSAL_KIND_STATUS[operation.refusals.set.kinds[code]];
}

const errorSchemas = new WeakMap<RefusalSet<Refusal>, z.ZodType>();

/** The per-run outcomes a batch carries when a later caller lookup failed (see UserLookupFailedError). */
const batchOutcomeSchema = z.discriminatedUnion('outcome', [
  z.object({
    runId: z.string(),
    outcome: z.literal('applied'),
    result: z.record(z.string(), z.unknown()),
  }),
  z.object({
    runId: z.string(),
    outcome: z.literal('refused'),
    refusal: z.record(z.string(), z.unknown()),
  }),
  z.object({ runId: z.string(), outcome: z.literal('not_attempted') }),
]);

/** A 503 from a lookup failure: `error` is the message; `outcomes` is present when a batch stopped partway. */
const lookupFailedErrorSchema = z
  .object({
    error: z.string(),
    detail: z.string().optional(),
    outcomes: z.array(batchOutcomeSchema).optional(),
  })
  .openapi('UserLookupFailure');

/**
 * A refused operation's body: `error` is the refusal's message, `refusal` what to branch on.
 * One OpenAPI component per refusal set, named after it, shared by every operation it serves.
 */
function refusalErrorSchema(set: RefusalSet<Refusal>): z.ZodType {
  const known = errorSchemas.get(set);
  if (known !== undefined) return known;
  const schema = z
    .object({ error: z.string(), refusal: set.schema.meta({ id: set.name }) })
    .openapi(`${set.name}Error`);
  errorSchemas.set(set, schema);
  return schema;
}

function registerOperation<Op extends AnyOperation>(
  app: OpenAPIHono,
  deps: DepsOf<Op>,
  operation: Op
): void {
  const { http, refusals } = operation;
  const input = operation.input.meta({ id: http.names.input });
  // A query is a flat object of strings; an operation read by GET must take one.
  if (http.method === 'get' && !(input instanceof z.ZodObject))
    throw new Error(`Operation ${operation.name} is read by GET but takes no object`);
  // Every operation refuses an input its schema does not match, before `run`; the table
  // refuses an `admin` entry's caller who may not, before that.
  const codes = [
    ...refusals.codes,
    'input_invalid',
    ...(operation.permission === 'admin' ? ['not_permitted'] : []),
  ];
  const kinds = new Set(codes.map(code => refusals.set.kinds[code]));
  const errorSchema = refusalErrorSchema(refusals.set);
  const refused = Object.fromEntries(
    [...kinds].map(kind => [
      REFUSAL_KIND_STATUS[kind],
      {
        content: { 'application/json': { schema: errorSchema } },
        description: refusals.set.describe(kind),
      },
    ])
  );
  // A `failed` refusal and a thrown failure share 500; a client tells them apart by `refusal`.
  const serverError = kinds.has('failed')
    ? {
        content: { 'application/json': { schema: z.union([errorSchema, errorResponseSchema]) } },
        description: `${refusals.set.describe('failed')}; or a server error`,
      }
    : jsonError('Server error');
  const definition = createRoute({
    method: http.method,
    path: http.path,
    tags: ['Workflows'],
    summary: http.summary,
    request:
      input instanceof z.ZodObject && http.method === 'get'
        ? { query: input }
        : // Required: an absent body is `input_invalid`, so an install-wide write sends `{}`.
          { body: { content: { 'application/json': { schema: input } }, required: true } },
    responses: {
      200: {
        content: {
          'application/json': { schema: operation.result.meta({ id: http.names.result }) },
        },
        description: 'Done, or nothing changed because it already was',
      },
      ...refused,
      ...(http.method === 'post' ? { 415: jsonError('The body is not a JSON document') } : {}),
      500: serverError,
      // Only an operation that checks the caller's permission needs to look them up.
      ...(operation.permission === 'anyone'
        ? {}
        : {
            503: {
              content: { 'application/json': { schema: lookupFailedErrorSchema } },
              description: 'The caller could not be looked up',
            },
          }),
    },
  });
  const refuse = (c: Context, refusal: Refusal): Response =>
    c.json({ error: refusal.message, refusal }, refusalStatus(operation, refusal.code));
  // The OpenAPI document reads the route; the handler, not a validator, reads the request.
  // A validator would read a body it does not take for JSON as `{}`, which a hold write
  // takes for the install; here a body is read once, and its parse decides. An absent body
  // is no input, which the input schema refuses.
  app.openAPIRegistry.registerPath(definition);
  app.on(http.method.toUpperCase(), http.path, async (c: Context) => {
    let raw: unknown;
    if (http.method === 'get') raw = c.req.query();
    else {
      const body = await c.req.text();
      try {
        raw = body === '' ? undefined : (JSON.parse(body) as unknown);
      } catch {
        return apiError(c, 415, 'The body must be a JSON document');
      }
    }
    // An input the schema refuses is the operation's `input_invalid` refusal, as on every
    // surface, not the API's generic validation error.
    try {
      const actor = await resolveRunActor(c);
      const outcome = await invokeOperation(operation, deps, raw, actor, 'api');
      if (outcome.ok) return c.json(outcome.result, 200);
      return refuse(c, outcome.refusal);
    } catch (error) {
      // Not knowing who asks is the request's failure, never a refusal of the operation.
      if (error instanceof UserLookupFailedError) {
        getLog().error(
          { err: error.cause, operation: operation.name },
          'api.operator_operation_failed'
        );
        return c.json(
          {
            error: error.message,
            ...(error.outcomes === undefined ? {} : { outcomes: error.outcomes }),
          },
          503
        );
      }
      getLog().error({ err: error, operation: operation.name }, 'api.operator_operation_failed');
      return apiError(c, 500, http.failure);
    }
  });
}

/** A route for every operation of `table`, at the HTTP address its entry names. */
export function registerOperationRoutes<T extends OperationTable>(
  app: OpenAPIHono,
  table: T,
  deps: TableDeps<T>
): void {
  for (const name of operationNames(table))
    registerOperation(app, depsOf(table, deps, name), table[name]);
}

/** Every operator operation over HTTP, through the same table the CLI and the chat tool call. */
export function registerOperatorOperationRoutes(app: OpenAPIHono, deps: OperatorDeps): void {
  registerOperationRoutes(app, operatorOperations, deps);
}
