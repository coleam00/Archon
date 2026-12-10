// @archon-test-isolated
/**
 * The attention operations over HTTP: each input goes in as the route's query or JSON body,
 * and the outcome is read back from the status and body, as a client would read them.
 */
import { OpenAPIHono } from '@hono/zod-openapi';
import {
  runAttentionConformance,
  type AttentionSurfaceOutcome,
} from '@archon/core/operations/attention-operations.conformance';
import {
  ATTENTION_OPERATION_ROUTES,
  ATTENTION_REFUSAL_STATUS,
  registerAttentionOperationRoutes,
} from './api.attention-operations';
import { validationErrorHook } from './openapi-defaults';

runAttentionConformance('HTTP', ({ deps }) => {
  // As the server builds it, so its default validation answer is in play.
  const app = new OpenAPIHono({ defaultHook: validationErrorHook });
  registerAttentionOperationRoutes(app, deps);
  return {
    call: async (op, input) => {
      const route = ATTENTION_OPERATION_ROUTES[op];
      const response =
        route.method === 'get'
          ? await app.request(
              `${route.path}?${new URLSearchParams(Object.entries(input).map(([key, value]): [string, string] => [key, String(value)]))}`
            )
          : await app.request(route.path, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(input),
            });
      const body = (await response.json()) as Record<string, unknown>;
      if (response.status === 200) return { ok: true, result: body };
      const { error, refusal } = body as { error: string } & Extract<
        AttentionSurfaceOutcome,
        { ok: false }
      >;
      if (refusal === undefined || response.status !== ATTENTION_REFUSAL_STATUS[refusal.code])
        throw new Error(`${String(response.status)}: ${JSON.stringify(body)}`);
      if (error !== refusal.message)
        throw new Error(`error is not the refusal's message: ${error}`);
      return { ok: false, refusal };
    },
  };
});
