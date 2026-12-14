/**
 * The operator operations over HTTP: one route per entry of the core operator table, at the
 * entry's own HTTP address, each validating the operation's input schema, calling its `run`,
 * and answering with its result or its refusal. This module owns only the transport: the
 * status of each refusal kind, and the OpenAPI each entry's schemas describe.
 */
import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import {
  depsOf,
  inputInvalid,
  operationNames,
  runOperation,
  type AnyOperation,
  type DepsOf,
  type InputOf,
  type OperationTable,
  type Refusal,
  type RefusalKind,
  type RefusalSet,
  type TableDeps,
} from '@archon/core/operations/operation';
import { operatorOperations, type OperatorDeps } from '@archon/core/operations/operator-operations';
import { UserLookupFailedError } from '@archon/core/operations/run-authorization';
import { resolveRunActor } from './api-request-auth';
import { apiError, getLog, getValidatedBody, getValidatedQuery, jsonError } from './api-route-kit';
import { errorSchema as errorResponseSchema } from './schemas/common.schemas';

type RefusalStatus = 400 | 403 | 404 | 409 | 500;

/**
 * The status of each refusal kind: 404 when nothing has what the input names, 403 when the
 * caller may not act, 409 when the state refuses the request, 400 when the request itself
 * does not fit, 500 when part of the work was done or could not be done. A caller who cannot
 * be looked up is not a refusal: 503.
 */
const REFUSAL_KIND_STATUS = {
  unknown: 404,
  forbidden: 403,
  conflict: 409,
  invalid: 400,
  failed: 500,
} as const satisfies Record<RefusalKind, RefusalStatus>;

/** The status a refusal of `operation` with `code` answers with. */
function refusalStatus(operation: AnyOperation, code: string): RefusalStatus {
  return REFUSAL_KIND_STATUS[operation.refusals.set.kinds[code]];
}

const errorSchemas = new WeakMap<RefusalSet<Refusal>, z.ZodType>();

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
  // Every operation refuses an input its schema does not match, before `run`.
  const kinds = new Set([...refusals.codes, 'input_invalid'].map(code => refusals.set.kinds[code]));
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
        : { body: { content: { 'application/json': { schema: input } }, required: true } },
    responses: {
      200: {
        content: {
          'application/json': { schema: operation.result.meta({ id: http.names.result }) },
        },
        description: 'Done, or nothing changed because it already was',
      },
      ...refused,
      500: serverError,
      // Only an operation that checks the caller's permission needs to look them up.
      ...(kinds.has('forbidden') ? { 503: jsonError('The caller could not be looked up') } : {}),
    },
  });
  const refuse = (c: Context, refusal: Refusal): Response =>
    c.json({ error: refusal.message, refusal }, refusalStatus(operation, refusal.code));
  // An input the schema refuses is the operation's `input_invalid` refusal, as on every
  // surface, not the API's generic validation error.
  const hook = (result: { success: boolean; error?: unknown }, c: Context): Response | undefined =>
    result.success || !(result.error instanceof z.ZodError)
      ? undefined
      : refuse(c, inputInvalid(result.error));
  app.openapi(
    definition,
    (async (c: Context) => {
      // The route validated it with the operation's own input schema, before this handler.
      const valid = (
        http.method === 'get'
          ? getValidatedQuery(c, operation.input)
          : getValidatedBody(c, operation.input)
      ) as InputOf<Op>;
      try {
        const actor = await resolveRunActor(c);
        const outcome = await runOperation(operation, deps, valid, actor, 'api');
        if (outcome.ok) return c.json(outcome.result, 200);
        return refuse(c, outcome.refusal);
      } catch (error) {
        // Not knowing who asks is the request's failure, never a refusal of the operation.
        if (error instanceof UserLookupFailedError) return apiError(c, 503, error.message);
        getLog().error({ err: error, operation: operation.name }, 'api.operator_operation_failed');
        return apiError(c, 500, http.failure);
      }
    }) as never,
    hook as never
  );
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
