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
import {
  operatorOperations,
  type OperatorDeps,
  type OperatorOperationName,
} from '@archon/core/operations/operator-operations';
import { createOperatorToken } from '@archon/core/db/operator-tokens';
import { offSurfaceCliText } from '@archon/core/orchestrator/operation-tools.test-fixture';
import { installOperatorId } from '@archon/core/operations/operator-identity';
import { registerOperationRoutes } from '../routes/api.operator-operations';
import { registerApiGate } from '../routes/api-gate';
import { operatorRoutes } from '../services/operator-routes';
import { MCP_OPERATION_TOOLS } from '../mcp/mcp-tools';
import { webAuthHeaderName } from '../auth/config';
import { validationErrorHook } from '../routes/openapi-defaults';

/** An app serving `table`, built as the server builds it, so its default validation answer is in play. */
export function operationApp<T extends OperationTable>(table: T, deps: TableDeps<T>): OpenAPIHono {
  const app = new OpenAPIHono({ defaultHook: validationErrorHook });
  registerOperationRoutes(app, table, deps);
  return app;
}

/**
 * The server's own operator operation routes and `/mcp` behind its API gate, built as the
 * server builds them.
 */
export function operatorApp(deps: OperatorDeps): OpenAPIHono {
  const app = new OpenAPIHono({ defaultHook: validationErrorHook });
  registerApiGate(app);
  operatorRoutes(deps).register(app);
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

/** The protocol revision the MCP surface speaks. */
export const MCP_REVISION = '2026-07-28';

/** A JSON-RPC answer: the result, or the error. */
export type McpAnswer =
  | { result: Record<string, unknown>; error?: undefined }
  | { error: { code: number; message: string }; result?: undefined };

/**
 * One MCP request to `app`'s `/mcp`, as a 2026-07-28 client sends it: the per-request `_meta`
 * envelope and the headers that must agree with the body. Answers the HTTP response; a JSON
 * body or an SSE stream are both read by `mcpAnswer`.
 */
export async function mcpRequest(
  app: OpenAPIHono,
  method: string,
  params: Record<string, unknown>,
  headers: Readonly<Record<string, string>> = {}
): Promise<Response> {
  return await app.request('/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': MCP_REVISION,
      'mcp-method': method,
      // The name a tool call or a resource read is for, which the header must repeat.
      ...(typeof (params.name ?? params.uri) === 'string'
        ? { 'mcp-name': String(params.name ?? params.uri) }
        : {}),
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': MCP_REVISION,
          'io.modelcontextprotocol/clientInfo': { name: 'conformance', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  });
}

/** The JSON-RPC answer a response carries, as a JSON body or as the last SSE message. */
export async function mcpAnswer(response: Response): Promise<McpAnswer> {
  const text = await response.text();
  if (!(response.headers.get('content-type') ?? '').startsWith('text/event-stream'))
    return JSON.parse(text) as McpAnswer;
  const data = text
    .split('\n')
    .filter(line => line.startsWith('data: '))
    .at(-1);
  if (data === undefined) throw new Error(`No message in the stream: ${text}`);
  return JSON.parse(data.slice('data: '.length)) as McpAnswer;
}

/** The tool the MCP surface calls for operation `name`, and what it sends it. */
function mcpToolCall(
  name: OperatorOperationName,
  input: Record<string, unknown>
): { tool: string; args: Record<string, unknown> } {
  // The feed is two tools: a wait takes a cursor, a list does not.
  const tools = Object.entries(MCP_OPERATION_TOOLS).filter(([tool, { operation }]) =>
    operation !== name
      ? false
      : name !== 'attentionFeed' || (tool === 'attention_wait') === (input.after !== undefined)
  );
  const [entry] = tools;
  if (entry !== undefined) return { tool: entry[0], args: input };
  return {
    tool: operatorOperations[name].readOnly ? 'operate_read' : 'operate_write',
    args: { name, input },
  };
}

/** A tool's reply as the operation's result: what the MCP tool adds or leaves out, undone. */
function operationResult(tool: string, result: Record<string, unknown>): Record<string, unknown> {
  // attention_list leaves out the feed's outcome; a read without a cursor is always "changed".
  if (tool === 'attention_list') return { outcome: 'changed', ...result };
  // attention_wait adds how to wait again, on either outcome.
  if (tool === 'attention_wait') {
    const { next, ...waited } = result;
    if (typeof next !== 'string') throw new Error('attention_wait did not say how to wait again.');
    return waited;
  }
  return result;
}

/**
 * The operator operations through MCP: each operation with a tool of its own (the attention
 * tools, `whoami`) through that tool and every other one through `operate_read` or
 * `operate_write`, by its `readOnly`, read back from the tool result's structured content,
 * which must agree with its text and its `isError`. MCP has no unnamed operator, so `call`
 * acts as a token named as the install names its operator, and `callNamed` as a token created under the name given.
 */
export function mcpSurface(app: OpenAPIHono): OperationSurface<OperatorOperationName> {
  const send = async (
    token: string,
    name: OperatorOperationName,
    input: Record<string, unknown>
  ): Promise<SurfaceOutcome> => {
    const { tool, args } = mcpToolCall(name, input);
    const answer = await mcpAnswer(
      await mcpRequest(
        app,
        'tools/call',
        { name: tool, arguments: args },
        { authorization: `Bearer ${token}` }
      )
    );
    if (answer.error !== undefined) throw new Error(`${tool}: ${JSON.stringify(answer.error)}`);
    const { structuredContent, content, isError } = answer.result as {
      structuredContent: Record<string, unknown>;
      content: { type: string; text: string }[];
      isError?: boolean;
    };
    if (
      JSON.stringify(JSON.parse(content[0]?.text ?? 'null')) !== JSON.stringify(structuredContent)
    )
      throw new Error(`${tool}: the text and the structured content differ.`);
    const { ok, refusal, ...result } = structuredContent as {
      ok: boolean;
      refusal: Extract<SurfaceOutcome, { ok: false }>['refusal'];
    };
    if ((isError === true) === ok) throw new Error(`${tool}: isError disagrees with ok.`);
    if (ok) return { ok: true, result: operationResult(tool, result) };
    // A model reads this message and may have no shell: it names arguments and operations.
    if (offSurfaceCliText(refusal.message))
      throw new Error(`${tool} refused with CLI text: ${refusal.message}`);
    return { ok: false, refusal };
  };
  let operator: Promise<string> | undefined;
  return {
    call: async (name, input) => {
      operator ??= createOperatorToken(installOperatorId(process.env) ?? 'operator').then(
        ({ token }) => token
      );
      return send(await operator, name, input);
    },
    callNamed: async (declared, name, input) =>
      send((await createOperatorToken(declared)).token, name, input),
  };
}
