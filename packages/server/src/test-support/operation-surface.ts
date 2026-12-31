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
import { installOperatorName } from '@archon/core/operations/operator-identity';
import { registerOperationRoutes } from '../routes/api.operator-operations';
import { registerApiGate } from '../routes/api-gate';
import { operatorRoutes } from '../services/operator-routes';
import { MCP_OPERATION_TOOLS } from '../mcp/mcp-tools';
import { asProxyUser } from './proxy-identity';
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
 * map, so a status that moves fails here. Every call is the operator's on a solo install,
 * except `callAs`, which a configured proxy identity header signs in. The operator names
 * itself as a client does, with an operator token created under that name.
 */
export function httpSurface<T extends OperationTable>(
  table: T,
  app: OpenAPIHono,
  status: Readonly<Record<string, number>>
): OperationSurface<keyof T & string> &
  Required<Pick<OperationSurface<keyof T & string>, 'callAs'>> {
  /** `identity` is the headers that name the caller; none is the operator. */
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
            { headers: identity }
          )
        : await app.request(path, {
            method: 'POST',
            headers: { ...identity, 'content-type': 'application/json' },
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
    // A `web` platform identity signs the request in through the configured proxy header.
    callAs: (webIdentity, name, input) =>
      asProxyUser(webIdentity, identity => send(name, input, identity)),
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

/** What serves `/mcp` to a test: an app in this process, or a server reached by its address. */
export interface McpEndpoint {
  request(path: string, init: RequestInit): Response | Promise<Response>;
}

/**
 * One MCP request to `app`'s `/mcp`, as a 2026-07-28 client sends it: the per-request `_meta`
 * envelope and the headers that must agree with the body. Answers the HTTP response; a JSON
 * body or an SSE stream are both read by `mcpAnswer`.
 */
export async function mcpRequest(
  app: McpEndpoint,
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
      operator ??= createOperatorToken(installOperatorName(process.env)).then(({ token }) => token);
      return send(await operator, name, input);
    },
    callNamed: async (declared, name, input) =>
      send((await createOperatorToken(declared)).token, name, input),
  };
}

/** One message of an event stream: a notification, or the answer that ends the stream. */
export interface McpStreamMessage {
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}

/** An open `events/stream` of `attention.changed`, read one message at a time. */
export interface McpEventStream {
  /** The next message but heartbeats; throws when none comes within `withinMs`. */
  next(withinMs?: number): Promise<McpStreamMessage>;
  /** Drop the connection, as a client that goes away does. */
  drop(): Promise<void>;
}

/** Open an event stream on `app`'s `/mcp` as the holder of `token`, from `cursor` or from now. */
export async function mcpEventStream(
  app: OpenAPIHono,
  token: string,
  params: { cursor?: string; arguments?: Record<string, unknown> } = {}
): Promise<McpEventStream> {
  const response = await mcpRequest(
    app,
    'events/stream',
    { name: 'attention.changed', ...params },
    { authorization: `Bearer ${token}` }
  );
  if (response.body === null) throw new Error('The stream has no body.');
  if (!(response.headers.get('content-type') ?? '').startsWith('text/event-stream'))
    throw new Error(`Not a stream: ${String(response.status)} ${await response.text()}`);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let text = '';
  /** Whole messages only: an SSE message ends at a blank line. */
  const read = async (): Promise<McpStreamMessage> => {
    for (;;) {
      const end = text.indexOf('\n\n');
      if (end === -1) {
        const { done, value } = await reader.read();
        if (done) throw new Error('The stream ended.');
        text += value;
        continue;
      }
      const data = text
        .slice(0, end)
        .split('\n')
        .find(line => line.startsWith('data: {'));
      text = text.slice(end + 2);
      if (data === undefined) continue;
      const message = JSON.parse(data.slice('data: '.length)) as McpStreamMessage;
      if (message.method !== 'notifications/events/heartbeat') return message;
    }
  };
  // Kept across calls: a call that found nothing in time leaves its read for the next one.
  let pending: Promise<McpStreamMessage> | undefined;
  return {
    next: async (withinMs = 5000) => {
      pending ??= read();
      const message = await Promise.race([pending, Bun.sleep(withinMs)]);
      if (message === undefined) throw new Error('No message came in time.');
      pending = undefined;
      return message;
    },
    drop: async () => {
      pending?.catch(() => undefined);
      await reader.cancel();
    },
  };
}
