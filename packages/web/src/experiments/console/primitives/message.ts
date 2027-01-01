import type { components } from '@/lib/api.generated';
type RawMessage = Pick<
  components['schemas']['Message'],
  'id' | 'role' | 'content' | 'metadata' | 'created_at'
>;
/**
 * Conversation message primitive. Runs have both `workflow_events` (structured)
 * and chat `messages` (the AI's and user's text). The Run detail page merges
 * both into a single timeline keyed by timestamp.
 */

import type { ProviderEvent } from '../lib/provider-events';

type MessageAttachments = components['schemas']['MessageAttachments'];

/** A file sent with a user message, as the chat shows it. */
export type MessageFile = Pick<MessageAttachments['files'][number], 'name' | 'size'>;

export type MessageRole = components['schemas']['Message']['role'];

export interface InlineToolCall
  extends Partial<
    Pick<
      Extract<ProviderEvent, { type: 'tool_call_update' }>,
      'output' | 'outputTruncated' | 'status' | 'refused' | 'exitCode'
    >
  > {
  /**
   * The tool's own name (`Bash`, `command_execution`, an MCP tool). Absent only for a
   * refusal the turn never started: the provider declined a call it never announced, so
   * no name was ever recorded.
   */
  name?: string;
  /** The provider's display title for this call when it gave one, such as the command it runs. */
  title?: string;
  input: Extract<ProviderEvent, { type: 'tool_call' }>['rawInput'];
  durationMs?: number;
  /**
   * The call's node finished and no outcome was recorded for it (its update row was
   * lost), so the call is not shown as still running.
   */
  outcomeUnrecorded?: true;
}

export interface InlineError {
  message: string;
  classification?: string;
}

/**
 * Framework-emitted messages carry a `category` in their metadata identifying
 * what they are (e.g. `workflow_dispatch_status` for the rocket-emoji
 * dispatch line, `workflow_status` for "starting workflow" prose). These
 * read as system chatter — the SDK / orchestrator narrating, not the agent
 * itself — and are hidden by default, surfaced as compact rows under the
 * System toggle.
 */
const SYSTEM_CATEGORY_PREFIXES = ['workflow_', 'system_'] as const;

export function isSystemCategory(category: string | null): boolean {
  if (category === null) return false;
  return SYSTEM_CATEGORY_PREFIXES.some(p => category.startsWith(p));
}

export interface WorkflowDispatchMeta {
  workflowName: string;
  workerConversationId?: string;
}

/** Completion metadata on a `workflow_result` message — identifies the finished run. */
export interface WorkflowResultMeta {
  workflowName: string;
  runId: string;
}

export interface Message {
  id: RawMessage['id'];
  role: MessageRole;
  content: RawMessage['content'];
  timestamp: RawMessage['created_at'];
  toolCalls: InlineToolCall[];
  error: InlineError | null;
  /** Files sent with a user message; empty when there are none. */
  files: MessageFile[];
  /** Framework category from metadata (e.g. workflow_dispatch_status, workflow_result). */
  category: string | null;
  /** Parsed workflowDispatch payload, if present on this message. */
  dispatch: WorkflowDispatchMeta | null;
  /** Parsed workflowResult payload — present on `workflow_result` messages. */
  workflowResult: WorkflowResultMeta | null;
  /**
   * The message relays this step's agent text, which the run also records as provider
   * events (`WorkflowMessageMetadata.nodeText`). Null on every other message.
   */
  nodeText: { stepName: string } | null;
  /**
   * The workflow engine stamped this message as one of its own sends that relays no node
   * text (`WorkflowMessageMetadata.engineNotice`). With `nodeText`, it tells a run recorded
   * by an engine that marks its relays from an older run.
   */
  engineNotice: boolean;
}

interface ParsedMetadata extends Partial<Record<keyof MessageAttachments, unknown>> {
  error?: { message: string; classification?: string };
  toolCalls?: {
    name: string;
    input?: InlineToolCall['input'];
    output?: string;
    duration?: number;
    status?: string;
    exitCode?: number;
  }[];
  category?: string;
  workflowDispatch?: {
    workflowName: string;
    workerConversationId?: string;
  };
  // Untrusted/raw shape straight from JSON.parse — stays inline (rather than
  // reusing WorkflowResultMeta) because toMessage validates it before producing
  // the domain value. Runtime may hand us null or wrong-typed fields regardless
  // of this annotation; the guard in toMessage is what enforces the contract.
  workflowResult?: {
    workflowName: string;
    runId: string;
  };
  nodeText?: unknown;
  engineNotice?: unknown;
}

function parseMetadata(raw: string): ParsedMetadata {
  if (raw.length === 0) return {};
  try {
    return JSON.parse(raw) as ParsedMetadata;
  } catch (e) {
    // Corrupt metadata degrades to "no metadata" (the message still renders as
    // plain prose) — but never silently: a malformed blob here is the kind of
    // thing that would otherwise hide a real workflow_result with no trace.
    console.warn('[console] failed to parse message metadata; treating as empty', {
      error: e,
      raw: raw.slice(0, 200),
    });
    return {};
  }
}

export function toMessage(raw: RawMessage): Message {
  const meta = parseMetadata(raw.metadata);
  const toolCalls: InlineToolCall[] = (meta.toolCalls ?? []).map(tc => ({
    name: tc.name,
    input: tc.input === undefined ? {} : tc.input,
    output: tc.output,
    durationMs: tc.duration,
    status:
      tc.status === 'completed' || tc.status === 'failed' || tc.status === 'cancelled'
        ? tc.status
        : undefined,
    exitCode: typeof tc.exitCode === 'number' ? tc.exitCode : undefined,
  }));
  const error: InlineError | null =
    meta.error !== undefined
      ? {
          message: meta.error.message,
          classification: meta.error.classification,
        }
      : null;
  const dispatch: WorkflowDispatchMeta | null =
    meta.workflowDispatch !== undefined
      ? {
          workflowName: meta.workflowDispatch.workflowName,
          workerConversationId: meta.workflowDispatch.workerConversationId,
        }
      : null;
  // Only a fully-formed payload yields a result (the hard-failure orchestrator path
  // can omit it) — guard both fields so a partial object never half-renders a card.
  // `!= null` (not `!== undefined`) so an explicit JSON `null` doesn't slip past and
  // make the `typeof wr.workflowName` access throw.
  const wr = meta.workflowResult;
  const workflowResult: WorkflowResultMeta | null =
    wr != null && typeof wr.workflowName === 'string' && typeof wr.runId === 'string'
      ? { workflowName: wr.workflowName, runId: wr.runId }
      : null;
  return {
    id: raw.id,
    role: raw.role,
    content: raw.content,
    timestamp: raw.created_at,
    toolCalls,
    error,
    files: readFiles(meta.files),
    category: meta.category ?? null,
    dispatch,
    workflowResult,
    nodeText: readNodeText(meta.nodeText),
    engineNotice: meta.engineNotice === true,
  };
}

function readFiles(value: unknown): MessageFile[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown): MessageFile[] => {
    if (typeof entry !== 'object' || entry === null) return [];
    if (!('name' in entry) || !('size' in entry)) return [];
    const { name, size } = entry;
    return typeof name === 'string' && name.length > 0 && typeof size === 'number'
      ? [{ name, size }]
      : [];
  });
}

function readNodeText(value: unknown): Message['nodeText'] {
  if (typeof value !== 'object' || value === null || !('stepName' in value)) return null;
  const { stepName } = value;
  return typeof stepName === 'string' && stepName.length > 0 ? { stepName } : null;
}
