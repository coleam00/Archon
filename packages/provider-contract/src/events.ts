import { z } from 'zod';
import { providerResultSchema } from './result';
import { providerSettledSchema } from './settled';

/**
 * The non-terminal events a provider streams during a turn. Names follow the Agent Client
 * Protocol (ACP, agentclientprotocol.com) where ACP has the concept; each field says whether
 * it comes from ACP or is an Archon addition. ACP discriminates session updates on
 * `sessionUpdate`; this contract discriminates on `type`, the key `result` and `settled`
 * already use, so one stream has one discriminator.
 *
 * Text events carry a whole block, not a token delta: a provider coalesces deltas and sends
 * the block at a block, tool or turn boundary. A warning may split a reply block;
 * later chunks mark continuations.
 */

/** ACP `agent_message_chunk`. */
export const agentMessageChunkSchema = z.object({
  type: z.literal('agent_message_chunk'),
  /** One whole block of the agent's reply. ACP wraps it in a `content` block; Archon carries the text. */
  text: z.string().min(1),
  /** Archon addition: append to the previous reply block across an immediate warning. */
  continuesPreviousBlock: z.literal(true).optional(),
});

/** ACP `agent_thought_chunk`. */
export const agentThoughtChunkSchema = z.object({
  type: z.literal('agent_thought_chunk'),
  /** One whole block of the agent's reasoning, as `agent_message_chunk.text`. */
  text: z.string().min(1),
});

/** ACP `tool_call`: the agent started a tool. */
export const toolCallSchema = z.object({
  type: z.literal('tool_call'),
  /**
   * ACP `toolCallId`. The provider's own id for the call, unique within the turn. The
   * engine never mints one: a provider whose SDK gives no id must make one up itself.
   */
  toolCallId: z.string().min(1),
  /** ACP `name` (optional there), the tool's programmatic name. Required here: every reader shows it. */
  name: z.string(),
  /** ACP `title` (required there), a human-readable label such as the command a shell tool runs. */
  title: z.string().optional(),
  /** ACP `rawInput`: providers may send any JSON value, including scalar tool arguments. */
  rawInput: z
    .json()
    // The OpenAPI exporter cannot traverse Zod's recursive JSON schema.
    .meta({
      type: ['string', 'number', 'boolean', 'object', 'array', 'null'],
      additionalProperties: true,
    })
    .optional(),
});

/**
 * What a reader shows for a tool call: its title when the provider gives one (a Codex
 * command), else its name. An empty title falls back too, so a call is never shown blank.
 */
export function toolCallDisplayName(call: { name: string; title?: string }): string {
  return call.title || call.name;
}

/**
 * Longest `tool_call_update.output` the contract accepts, in Unicode code points: the unit
 * JSON Schema's `maxLength` counts, so a provider validating against the published schema
 * and the engine's parse agree.
 */
export const TOOL_OUTPUT_MAX_CHARS = 16_384;

/** The string index where the first `TOOL_OUTPUT_MAX_CHARS` code points end, or `undefined` when the text fits. */
function toolOutputCutIndex(text: string): number | undefined {
  // A code point is one or two UTF-16 units, so text this short always fits.
  if (text.length <= TOOL_OUTPUT_MAX_CHARS) return undefined;
  let index = 0;
  for (let points = 0; points < TOOL_OUTPUT_MAX_CHARS; points++) {
    if (index >= text.length) return undefined;
    index += (text.codePointAt(index) ?? 0) > 0xffff ? 2 : 1;
  }
  return index < text.length ? index : undefined;
}

/**
 * How a tool call ended. ACP `completed` and `failed`; `cancelled` is an Archon addition
 * for a call the turn interrupted before it finished. ACP's non-terminal `pending` and
 * `in_progress` are left out: a tool call has one update, the one that closes it.
 */
export const toolCallStatusSchema = z.enum(['completed', 'failed', 'cancelled']);

/** ACP `tool_call_update`, restricted to the one update that closes a call. */
export const toolCallUpdateSchema = z
  .object({
    type: z.literal('tool_call_update'),
    /** ACP `toolCallId`; matches an earlier `tool_call`. */
    toolCallId: z.string().min(1),
    /** ACP `status`, terminal values only. */
    status: toolCallStatusSchema,
    /** Archon addition: provider-reported permission refusal; the terminal status remains `failed`. */
    refused: z.literal(true).optional(),
    /**
     * Archon addition: the tool's output as text, capped at `TOOL_OUTPUT_MAX_CHARS`. ACP
     * carries output as `content` blocks or `rawOutput`. The provider truncates with
     * `truncateToolOutput`, so the stored output is the one it emitted.
     */
    output: z
      .string()
      .refine(text => toolOutputCutIndex(text) === undefined, {
        message: `Tool output exceeds ${String(TOOL_OUTPUT_MAX_CHARS)} code points`,
      })
      .meta({ maxLength: TOOL_OUTPUT_MAX_CHARS })
      .optional(),
    /** Archon addition: set only when `truncateToolOutput` cut the output. */
    outputTruncated: z.literal(true).optional(),
    /** Archon addition: the exit code of a tool that runs a process, when the SDK reports one. */
    exitCode: z.number().int().optional(),
  })
  .superRefine((update, ctx) => {
    if (update.refused !== undefined && update.status !== 'failed')
      ctx.issues.push({
        code: 'custom',
        message: 'A refusal is a failed update',
        input: update,
        path: ['refused'],
      });
  });

/** Archon addition (ACP has no warning update): something the operator should see that did not fail the turn. */
export const providerWarningSchema = z.object({
  /** Provider-namespaced identifier, such as `claude.node_config_ignored`. Readers branch on this, never on `message`. */
  code: z.string().min(1),
  /** Text for the operator. */
  message: z.string(),
});
export type ProviderWarning = z.infer<typeof providerWarningSchema>;

export const warningSchema = providerWarningSchema.extend({ type: z.literal('warning') });

/**
 * Archon addition (ACP has no MCP status update): the state of one MCP server the turn
 * configured. The values are the Claude Agent SDK's `McpServerStatus` states.
 */
export const mcpServerStatusSchema = z.object({
  type: z.literal('mcp_server_status'),
  /** The server's name as configured. */
  server: z.string().min(1),
  status: z.enum(['connected', 'failed', 'needs_auth', 'pending', 'disabled']),
  /** The vendor's error text, for the operator. Nothing branches on it. */
  error: z.string().optional(),
});

/** ACP session compaction (a Preview feature there): the provider shrank the context window. */
export const compactionSchema = z.object({
  type: z.literal('compaction'),
  phase: z.enum(['started', 'completed']),
  /** Archon addition: whether the user asked for it or the provider ran it on its own. */
  trigger: z.enum(['manual', 'auto']).optional(),
  /** Archon addition: context tokens before compaction. */
  tokensBefore: z.number().int().nonnegative().optional(),
  /** Archon addition: context tokens after compaction. */
  tokensAfter: z.number().int().nonnegative().optional(),
});

/** Statuses that end a subtask. Conformance requires every started subtask to reach one before `settled`. */
export const subtaskTerminalStatusSchema = z.enum(['completed', 'failed', 'stopped']);

/**
 * Archon addition (ACP has no subtask update): work the agent delegated, such as a Claude
 * subagent. Each event upserts the subtask by `taskId`, as ACP tool call updates do by id.
 */
export const subtaskSchema = z.object({
  type: z.literal('subtask'),
  /** The provider's id for the subtask. */
  taskId: z.string().min(1),
  status: z.enum(['started', 'running', ...subtaskTerminalStatusSchema.options]),
  /** What the subtask is doing, for the operator. */
  description: z.string().optional(),
  /** The latest progress or final summary. */
  summary: z.string().optional(),
  /** The provider's kind of subtask, such as `local_agent`. */
  taskType: z.string().optional(),
  /** The `toolCallId` of the tool call that started the subtask. */
  parentToolCallId: z.string().optional(),
  /** The last tool the subtask ran. */
  lastToolName: z.string().optional(),
  /** Where the provider wrote the subtask's output. */
  outputFile: z.string().optional(),
  /** Usage the provider reports for the subtask, passed through untyped. */
  usage: z.record(z.string(), z.unknown()).optional(),
});

/** Archon addition (ACP has no hook update): a user-configured hook ran. */
export const hookSchema = z.object({
  type: z.literal('hook'),
  /** The provider's id for this hook run; the start and the end share it. */
  hookId: z.string().min(1),
  hookName: z.string(),
  /** The event that fired the hook, such as `PreToolUse`. */
  hookEvent: z.string(),
  status: z.enum(['started', 'succeeded', 'failed', 'cancelled']),
  exitCode: z.number().int().optional(),
});

/**
 * ACP v2 `state_update`. ACP's `idle` is left out: the end of a turn is `settled`, and
 * two terminal signals would have to be kept in agreement.
 */
export const stateUpdateSchema = z.object({
  type: z.literal('state_update'),
  /** `requires_action`: the agent waits on the user, such as for a permission answer. */
  state: z.enum(['running', 'requires_action']),
});

/** Provider activity that resets the idle watchdog without starting a new result phase. */
export const heartbeatSchema = z.object({ type: z.literal('heartbeat') });

/** Every non-terminal event a provider may stream. */
export const providerEventSchema = z.discriminatedUnion('type', [
  agentMessageChunkSchema,
  agentThoughtChunkSchema,
  toolCallSchema,
  toolCallUpdateSchema,
  warningSchema,
  mcpServerStatusSchema,
  compactionSchema,
  subtaskSchema,
  hookSchema,
  stateUpdateSchema,
  heartbeatSchema,
]);
export type ProviderEvent = z.infer<typeof providerEventSchema>;

/**
 * Archon addition (ACP has no such update): the native session this query runs in, sent as
 * soon as the provider's SDK confirms it, so a turn stopped before its first `result` can
 * still be resumed. Optional: a provider that learns its session only at the result sends
 * none. At most once per query, before the first `result`, and only the session the SDK
 * confirmed, never the requested resume id echoed back. When a `result` also carries a
 * `sessionId`, the result's is authoritative.
 *
 * It is turn metadata, not an event: it stays out of `providerEventSchema`, which workflow
 * nodes record.
 */
export const providerSessionSchema = z.object({
  type: z.literal('session'),
  sessionId: z.string().min(1),
});
export type ProviderSession = z.infer<typeof providerSessionSchema>;

/** Everything a provider's stream may yield: its events and `session`, then `result`, then `settled`. */
export const providerChunkSchema = z.discriminatedUnion('type', [
  providerEventSchema,
  providerSessionSchema,
  providerResultSchema.extend({ type: z.literal('result') }),
  providerSettledSchema,
]);
export type ProviderChunk = z.infer<typeof providerChunkSchema>;

/** Caps tool output at `TOOL_OUTPUT_MAX_CHARS` code points, so the cut never splits a character's surrogate pair. */
export function truncateToolOutput(text: string): { output: string; outputTruncated?: true } {
  const end = toolOutputCutIndex(text);
  if (end === undefined) return { output: text };
  return { output: text.slice(0, end), outputTruncated: true };
}
