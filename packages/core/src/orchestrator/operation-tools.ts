/**
 * How an operator operation becomes a model's tool, for every tool surface: the chat tools
 * here and the MCP tools the server serves. This module owns the translation: the tool's JSON
 * Schema, its description, the reply envelope, and the call by name through `invokeOperation`,
 * as the CLI and the HTTP API call it. A new table entry is a chat tool with no change here.
 *
 * Every entry a model may call (`modelMayCall`) is offered to every actor. The table refuses a
 * caller who may not use an entry (`not_permitted`) when the tool is called, before it reads
 * the input; a per-actor catalog would protect nothing more, and would change a Codex thread's
 * fixed catalog whenever a different user spoke in a shared thread.
 */
import type { NativeTool } from '@archon/providers/types';
import { createLogger } from '@archon/paths';
import type { RecordSurface } from '@archon/workflows/schemas/record-surface';
import { z } from 'zod';
import {
  depsOf,
  invokeOperation,
  operationNames,
  type AnyOperation,
  type OperationOutcome,
  type OperationPermission,
  type OperationResult,
  type OperationTable,
  type Refusal,
  type TableDeps,
} from '../operations/operation';
import { modelMayCall } from '../operations/model-surfaces';
import {
  UserLookupFailedError,
  type RunActor,
  type UserLookupBatchOutcome,
} from '../operations/run-authorization';
import { toError } from '../utils/error';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  return (cachedLog ??= createLogger('orchestrator.operation_tools'));
}

/** Who may call a tool, in the words its description gives the model; the roles are `whoami`'s. */
const MAY_USE: { readonly [P in OperationPermission]: string } = {
  anyone: 'Anyone may use it.',
  runStarter: 'Refused unless the caller started the run or its role is operator or admin.',
  identified:
    'Any identified caller may use it; continuing (adopting or superseding) a run is refused unless the caller started that run or its role is operator or admin.',
  conversationAccess: 'Refused unless the caller may reach the conversation it names.',
  admin: "Refused unless the caller's role is operator or admin.",
};

/** The reply every operation tool gives: the envelope `--json` prints. */
const REPLY =
  'The reply is JSON: {"ok":true,...result} when it did what was asked, {"ok":false,"refusal":{"code","message",...}} when it refused, or {"ok":false,"error","outcomes":[...]} when a caller lookup failed partway through an item-wide batch, with the same codes as the CLI and HTTP API.';

type JsonSchema = Record<string, unknown>;

const isObjectSchema = (schema: unknown): schema is JsonSchema & { type: 'object' } =>
  typeof schema === 'object' && schema !== null && (schema as JsonSchema).type === 'object';

/**
 * One object variant of a union input: a tool's schema must be an object at its top level for
 * every provider (Anthropic, Codex, MCP), so the variants of a union input (a run or an item)
 * are merged into one object whose properties are all theirs and whose required keys are the
 * ones every variant requires. The operation's own parse still judges each combination and
 * refuses with `input_invalid`.
 */
function mergeVariants(name: string, variants: readonly unknown[]): JsonSchema {
  const properties: Record<string, unknown> = {};
  let required: string[] | undefined;
  for (const variant of variants) {
    if (!isObjectSchema(variant))
      throw new Error(`Operation ${name}: a variant of its input is not an object.`);
    for (const [key, schema] of Object.entries((variant.properties ?? {}) as JsonSchema)) {
      if (key in properties && JSON.stringify(properties[key]) !== JSON.stringify(schema))
        throw new Error(`Operation ${name}: its input variants disagree on '${key}'.`);
      properties[key] = schema;
    }
    const own = (variant.required ?? []) as string[];
    required = required === undefined ? own : required.filter(key => own.includes(key));
  }
  return { type: 'object', properties, required: required ?? [], additionalProperties: false };
}

/**
 * The JSON Schema of `operation`'s input as a tool takes it: an object, its union variants
 * merged, each property with the description its schema gives it.
 * Throws for an input with no object form, so a new entry of that kind fails the table's
 * test rather than reaching a provider.
 */
export function toolInputSchema(operation: AnyOperation): JsonSchema {
  const { $schema: _dialect, ...schema } = z.toJSONSchema(operation.input, {
    io: 'input',
  }) as JsonSchema;
  const union = schema.anyOf ?? schema.oneOf;
  const object = Array.isArray(union) ? mergeVariants(operation.name, union) : schema;
  if (!isObjectSchema(object))
    throw new Error(`Operation ${operation.name}: its input is not an object.`);
  return object;
}

/**
 * What input `key` of `operation` means, as its schema describes it: the text a tool's schema
 * shows, for a surface that prints it. Any operation has one, also those a model may not call.
 */
export function inputDescription(operation: AnyOperation, key: string): string {
  const properties = toolInputSchema(operation).properties as
    | Readonly<Record<string, JsonSchema | undefined>>
    | undefined;
  const description = properties?.[key]?.description;
  if (typeof description !== 'string' || description === '')
    throw new Error(`Operation ${operation.name}: its input '${key}' has no description.`);
  return description;
}

/**
 * The JSON Schema of what `operation` answers when it did what was asked: the fields beside
 * `"ok": true` in the reply, a union kept as one. `reused: 'ref'` writes a part that repeats once,
 * under `$defs`; inlined, a result of several variants is several times as long.
 */
export function operationResultSchema(operation: AnyOperation): JsonSchema {
  const { $schema: _dialect, ...schema } = z.toJSONSchema(operation.result, {
    reused: 'ref',
  }) as JsonSchema;
  return schema;
}

/**
 * What a tool says `operation` does, who may use it, and how it replies. `summary` replaces the
 * entry's own for a tool that does less than the entry, such as a feed tool that never waits.
 */
export function operationToolDescription(
  operation: AnyOperation,
  summary: string = operation.http.summary
): string {
  return `${summary}. ${MAY_USE[operation.permission]} ${REPLY}`;
}

/** The names of `table`'s entries a model may call: what every tool surface offers. */
export function modelOperationNames<T extends OperationTable>(table: T): (keyof T & string)[] {
  return operationNames(table).filter(name => modelMayCall(table[name]));
}

/**
 * The reply every operation tool gives, on every tool surface: the envelope `--json` prints,
 * a refusal, or a batch stopped partway by a caller lookup failure with its per-run outcomes.
 */
export type OperationToolReply =
  | { readonly ok: true; readonly [key: string]: unknown }
  | { readonly ok: false; readonly refusal: Refusal }
  | {
      readonly ok: false;
      readonly error: string;
      readonly outcomes: readonly UserLookupBatchOutcome[];
    };

/**
 * Run entry `name` of `table` as a tool call for `actor`, recorded as coming through `via`,
 * and answer with the reply envelope. A refusal is the reply; a batch interrupted by a caller
 * lookup failure replies with the error and one outcome per run; any other failure is logged
 * and thrown, which the tool surface reports to the model as a failed call.
 */
export async function invokeOperationTool<T extends OperationTable, N extends keyof T & string>(
  table: T,
  deps: TableDeps<T>,
  name: N,
  raw: unknown,
  actor: RunActor,
  via: RecordSurface
): Promise<OperationToolReply> {
  return toolReply(name, via, () =>
    invokeOperation(table[name], depsOf(table, deps, name), raw, actor, via)
  );
}

/** The reply to a call of operation `name`, as `invokeOperationTool` describes it. */
async function toolReply(
  name: string,
  via: RecordSurface,
  call: () => Promise<OperationOutcome<OperationResult, Refusal>>
): Promise<OperationToolReply> {
  try {
    const outcome = await call();
    return outcome.ok ? { ok: true, ...outcome.result } : { ok: false, refusal: outcome.refusal };
  } catch (e: unknown) {
    const err = toError(e);
    // The operation's name and surface only: the input may carry the user's own words.
    getLog().error({ err, operation: name, via }, 'operation_tool.failed');
    if (err instanceof UserLookupFailedError && err.outcomes !== undefined) {
      return { ok: false, error: err.message, outcomes: err.outcomes };
    }
    throw err;
  }
}

/** How a surface runs the entries it adds something to, each by its name and still through the table. */
type OwnCalls<T extends OperationTable> = {
  readonly [N in keyof T]?: (raw: unknown) => Promise<OperationOutcome<OperationResult, Refusal>>;
};

/**
 * Every entry of `table` a model may call as a chat tool for `actor`, run over `deps` and
 * recorded as coming through `via`. The surface runs the entries in `own` itself; their tools
 * and replies stay the table's.
 */
export function operationTools<T extends OperationTable>(
  table: T,
  deps: TableDeps<T>,
  actor: RunActor,
  via: RecordSurface,
  own: OwnCalls<T> = {}
): NativeTool[] {
  return modelOperationNames(table).map(name => {
    const operation = table[name];
    const ownCall = own[name];
    return {
      name,
      description: operationToolDescription(operation),
      inputSchema: {
        jsonSchema: toolInputSchema(operation) as Record<string, z.core.util.JSONType>,
      },
      handler: async (input): Promise<string> =>
        JSON.stringify(
          ownCall === undefined
            ? await invokeOperationTool(table, deps, name, input, actor, via)
            : await toolReply(name, via, () => ownCall(input))
        ),
    };
  });
}
