/**
 * `/mcp`: the operator table over MCP (Streamable HTTP, protocol revision 2026-07-28, stateless,
 * with the SDK's stateless fallback for a client that still sends `initialize`). HTTP only: a
 * local agent with a shell uses the CLI.
 *
 * Every call acts as the operator a named token names (`Authorization: Bearer archon_op_…`). The
 * API gate (`api-gate.ts`) answers every request without a live token, and a failed lookup,
 * before this route. Nothing is kept between requests: each one gets a fresh server, and the
 * attention cursor is the client's resume. `/mcp/skills/archon-attention.tar.gz` serves the same
 * skill as files, for a client that loads skills from a folder, behind the same gate.
 */
import type { OpenAPIHono } from '@hono/zod-openapi';
import {
  createMcpHandler,
  McpServer,
  type AuthInfo,
  type StandardSchemaWithJSON,
} from '@modelcontextprotocol/server';
import type { OperatorDeps } from '@archon/core/operations/operator-operations';
import type { RunActor } from '@archon/core/operations/run-authorization';
import type { OperationToolReply } from '@archon/core/orchestrator/operation-tools';
import { ATTENTION_SKILL_NAME, attentionSkillTree } from '@archon/core/operations/attention-skill';
import { appVersion } from '../app-version';
import { getLog } from '../server-log';
import { operatorTokenOf, resolveRunActor } from '../routes/api-request-auth';
import {
  attentionToolDefinition,
  callAttentionTool,
  callOperate,
  MCP_ATTENTION_TOOLS,
  operateDescription,
  operateInputJsonSchema,
} from './mcp-tools';
import { mcpSkill } from './mcp-skill';

type ToolInput = Record<string, unknown>;

/**
 * A tool input schema the SDK publishes and never enforces: the operation's own parse refuses a
 * bad input with `input_invalid`, the refusal the CLI and HTTP give, where an SDK check would
 * answer a JSON-RPC error only MCP gives.
 */
function publishedOnly(jsonSchema: Record<string, unknown>): StandardSchemaWithJSON<ToolInput> {
  return {
    '~standard': {
      version: 1,
      vendor: 'archon',
      validate: value =>
        typeof value === 'object' && value !== null && !Array.isArray(value)
          ? { value: value as ToolInput }
          : { issues: [{ message: 'The arguments are not an object.' }] },
      jsonSchema: { input: () => jsonSchema, output: () => jsonSchema },
    },
  };
}

/** A reply as a tool result: the envelope as text and as structured content. */
function toolResult(reply: OperationToolReply) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(reply) }],
    structuredContent: { ...reply },
    // A refusal is an error the model reads and can correct; the envelope is the same.
    isError: !reply.ok,
  };
}

/** The server one request gets: the tool set and the skill, acting as `actor`. */
async function mcpServer(deps: OperatorDeps, actor: RunActor): Promise<McpServer> {
  const server = new McpServer({ name: 'archon', version: appVersion });
  for (const [name, tool] of Object.entries(MCP_ATTENTION_TOOLS)) {
    const { inputSchema, description } = attentionToolDefinition(tool);
    server.registerTool(
      name,
      {
        description,
        inputSchema: publishedOnly(inputSchema),
        annotations: { readOnlyHint: tool.readOnly, destructiveHint: tool.destructive },
      },
      async input => toolResult(await callAttentionTool(tool, deps, input, actor))
    );
  }
  server.registerTool(
    'operate',
    {
      description: operateDescription(),
      inputSchema: publishedOnly(operateInputJsonSchema()),
      // Some operations delete or end work.
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async input => toolResult(await callOperate(deps, input, actor))
  );
  (await mcpSkill()).attach(server);
  return server;
}

/** Mount `/mcp` on `app`, after the API gate, over the operator `deps`. */
export function registerMcpRoute(app: OpenAPIHono, deps: OperatorDeps): void {
  // Who each request acts as, keyed by the auth info the route hands the SDK, which passes it
  // to the factory untouched. Nothing outlives the request.
  const actors = new WeakMap<AuthInfo, RunActor>();
  const handler = createMcpHandler(
    ({ authInfo }) => {
      const actor = authInfo === undefined ? undefined : actors.get(authInfo);
      if (actor === undefined)
        throw new Error('An MCP request reached its server without an actor.');
      return mcpServer(deps, actor);
    },
    {
      legacy: 'stateless',
      onerror: err => {
        getLog().warn({ err }, 'mcp.request_failed');
      },
    }
  );
  const archive = `${ATTENTION_SKILL_NAME}.tar.gz`;
  app.get(`/mcp/skills/${archive}`, async c => {
    const bytes = await new Bun.Archive(attentionSkillTree(), { compress: 'gzip' }).bytes();
    return c.body(bytes, 200, {
      'Content-Type': 'application/gzip',
      'Content-Disposition': `attachment; filename="${archive}"`,
    });
  });
  app.all('/mcp', async c => {
    const token = await operatorTokenOf(c);
    if (token.kind !== 'operator')
      throw new Error('/mcp was reached without an operator token; the API gate answers that.');
    // Never the token itself: the SDK and its logs see only who the token names.
    const authInfo: AuthInfo = { token: '', clientId: token.declared, scopes: [] };
    actors.set(authInfo, await resolveRunActor(c));
    return handler.fetch(c.req.raw, { authInfo });
  });
}
