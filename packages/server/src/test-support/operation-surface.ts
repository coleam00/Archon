/**
 * The HTTP API as a conformance surface over any operation table: each input goes in as the
 * route's query or JSON body, and the outcome is read back from the status and body, as a
 * client would read them.
 */
import { OpenAPIHono } from '@hono/zod-openapi';
import type { OperationTable, TableDeps } from '@archon/core/operations/operation';
import type {
  OperationSurface,
  SurfaceOutcome,
} from '@archon/core/operations/operation.conformance';
import type { OperatorDeps } from '@archon/core/operations/operator-operations';
import { createOperatorToken } from '@archon/core/db/operator-tokens';
import {
  registerOperationRoutes,
  registerOperatorOperationRoutes,
} from '../routes/api.operator-operations';
import { registerApiGate } from '../routes/api-gate';
import { webAuthHeaderName } from '../auth/config';
import { validationErrorHook } from '../routes/openapi-defaults';

/** An app serving `table`, built as the server builds it, so its default validation answer is in play. */
export function operationApp<T extends OperationTable>(table: T, deps: TableDeps<T>): OpenAPIHono {
  const app = new OpenAPIHono({ defaultHook: validationErrorHook });
  registerOperationRoutes(app, table, deps);
  return app;
}

/** The server's own operator operation routes behind its API gate, built as the server builds them. */
export function operatorApp(deps: OperatorDeps): OpenAPIHono {
  const app = new OpenAPIHono({ defaultHook: validationErrorHook });
  registerApiGate(app);
  registerOperatorOperationRoutes(app, deps);
  return app;
}

/**
 * `table`'s operations through the HTTP API `app` serves. `status` is the status the caller
 * expects for each refusal code, stated by the test rather than read from the server's own
 * map, so a status that moves fails here. `headers` go on every request, such as the
 * trusted-proxy identity header that makes the caller a user rather than the operator. The
 * operator names itself as a client does, with an operator token created under that name.
 */
export function httpSurface<T extends OperationTable>(
  table: T,
  app: OpenAPIHono,
  status: Readonly<Record<string, number>>,
  headers: Readonly<Record<string, string>> = {}
): OperationSurface<keyof T & string> {
  /** `identity` names the caller in place of any identity `headers` carries. */
  const send = async (
    name: keyof T & string,
    input: Record<string, unknown>,
    identity: Record<string, string> = {}
  ): Promise<SurfaceOutcome> => {
    const operation = table[name];
    const { method, path } = operation.http;
    const response =
      method === 'get'
        ? await app.request(
            `${path}?${new URLSearchParams(Object.entries(input).map(([key, value]): [string, string] => [key, String(value)]))}`,
            { headers: { ...headers, ...identity } }
          )
        : await app.request(path, {
            method: 'POST',
            headers: { ...headers, ...identity, 'content-type': 'application/json' },
            body: JSON.stringify(input),
          });
    const body = (await response.json()) as Record<string, unknown>;
    if (response.status === 200) return { ok: true, result: body };
    const { error, refusal } = body as { error: string } & Extract<SurfaceOutcome, { ok: false }>;
    if (refusal === undefined || response.status !== status[refusal.code])
      throw new Error(`${String(response.status)}: ${JSON.stringify(body)}`);
    if (error !== refusal.message) throw new Error(`error is not the refusal's message: ${error}`);
    return { ok: false, refusal };
  };
  return {
    call: (name, input) => send(name, input),
    // A `web` platform identity signs the request in through the trusted proxy header.
    callAs: (webIdentity, name, input) => send(name, input, { [webAuthHeaderName()]: webIdentity }),
    callNamed: async (declared, name, input) => {
      const { token } = await createOperatorToken(declared);
      return send(name, input, { authorization: `Bearer ${token}` });
    },
  };
}
