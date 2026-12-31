import { isRecord } from '@archon/paths/record';
// ajv MUST resolve to ^8 — a transitive ajv@6 has a different API/draft.
import Ajv, { type ErrorObject, type ValidateFunction } from 'ajv';
import { readEngineAsks } from './compiled-command';
import type { AuthoredDagNode } from './schemas';
import { parseItemAsks } from './schemas/item-ask';
import { metricOutputSchema } from './schemas/metric';

// ─── Schema validation (ajv) ─────────────────────────────────────────────────

/**
 * Single process-wide ajv instance. `strict: false` keeps it tolerant of the
 * dialect drift real author schemas carry (unknown keywords/formats are ignored
 * rather than throwing at compile time); `allErrors: true` surfaces every
 * failure at once so a reask prompt can list them all. `verbose: true` gives each
 * error its `parentSchema`, so an additional-property error can quote what the
 * object's own description says belongs there.
 */
const ajv = new Ajv({ allErrors: true, strict: false, verbose: true });

/**
 * Compiled-validator cache keyed by {@link schemaKey}. Compilation is the
 * cost (validation is cheap), and equal schemas reach here as distinct objects:
 * include expansion clones a node's `output_format`, and every discovery re-parses
 * each file. Keying on content compiles each distinct schema once per process, and
 * the validator the loader compiled is the one the executor validates with.
 *
 * The map lives for the process. Its size is bounded by the distinct schema texts
 * the process has seen, which for a long-lived `archon serve` grows only as authors
 * edit schemas. Sharing one validator between callers is safe because each caller
 * reads `validate.errors` synchronously, right after its own call.
 *
 * A failed compile is not cached, so a broken schema reports the same message on
 * every attempt.
 */
const validatorCache = new Map<string, ValidateFunction>();

/**
 * The schema's content as a key that two schemas share only when ajv would read them
 * alike. Plain JSON text is not that: a YAML schema can hold `.inf` or `.nan`, which
 * `JSON.stringify` writes as `null`, so `maximum: .inf` and `maximum: null` would share
 * one entry and the second would skip its own compile error. Tagging every string and
 * every non-finite number keeps them apart; `"s.inf"` and `"nInfinity"` cannot meet.
 */
function schemaKey(schema: Record<string, unknown>): string {
  return JSON.stringify(schema, (_key, value: unknown) => {
    if (typeof value === 'string') return `s${value}`;
    if (typeof value === 'number' && !Number.isFinite(value)) return `n${value}`;
    return value;
  });
}

/**
 * The validator for `schema`, compiled on the first sight of its content and kept
 * in {@link validatorCache}. Throws ajv's compile error unchanged; both public
 * entry points translate it.
 *
 * The `removeSchema` call drops ajv's OWN registry entry while keeping the
 * compiled function. Without it, a schema that declares `$id` registers that id
 * process-wide, and the next compile of a different schema with the same `$id`
 * — an author's corrected file, or two workflows that share an id — throws
 * `schema with key or id "…" already exists`, turning a valid workflow into a
 * spurious load failure. Nothing here resolves a `$ref` against another node's
 * schema, so the registry has no other job.
 */
function compiledValidator(schema: Record<string, unknown>): ValidateFunction {
  const key = schemaKey(schema);
  const cached = validatorCache.get(key);
  if (cached) return cached;
  try {
    const validate = ajv.compile(schema);
    validatorCache.set(key, validate);
    return validate;
  } finally {
    // ajv registers a `$id` BEFORE it resolves references, so a compile that throws on
    // a dangling `$ref` still leaves the id registered; without this the author's next
    // attempt with the same `$id` fails with "already exists" instead of their real error.
    ajv.removeSchema(schema);
  }
}

/**
 * Compile a declared `output_format` and report why ajv rejected it, or `null`
 * when it compiles. The workflow loader calls this for every node schema so a
 * contract that cannot be enforced fails the file BEFORE a provider is paid,
 * instead of surfacing as a runtime warning after the spend.
 *
 * `strict: false` keeps tolerated dialect annotations (unknown keywords and
 * formats) compiling, so only a schema ajv genuinely rejects — a dangling
 * `$ref`, an invalid keyword value — produces a message. A successful compile
 * warms the same cache {@link validateStructuredOutput} reads, so the load-time
 * check costs nothing at runtime.
 */
export function compileOutputSchema(schema: Record<string, unknown>): string | null {
  try {
    compiledValidator(schema);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Discriminated so the `errors` array only exists on the failure branch — the
 * caller can't read errors off a valid result, and a valid result can't smuggle
 * a non-empty errors list.
 */
export type StructuredValidationResult = { valid: true } | { valid: false; errors: string[] };

/**
 * Validate a parsed structured-output value against a declared JSON Schema.
 * {@link validateNodeOutput} runs it for EVERY provider that declares `output_format` — even
 * SDK-enforced ones (Claude/Codex) need this net for the refusal /
 * `max_tokens`-truncation edges that bypass grammar-constrained decoding.
 *
 * The author's schema is validated as written — `additionalProperties` is NOT
 * required (that is an OpenAI-strict-mode concern handled separately by the
 * Codex normalizer), and optional fields stay optional.
 *
 * A schema ajv cannot compile (exotic dialect, bad `$ref`) is reported through
 * the `onCompileError` hook and the value is NOT judged here — the result is
 * `{ valid: true }` because this helper has no schema to judge against. Deciding
 * what an unenforceable contract means belongs to the caller: the dag-executor
 * fails the node, because {@link compileOutputSchema} already rejects such a
 * schema at load time, so reaching this branch means a declared contract would
 * otherwise cross a boundary unenforced.
 */
export function validateStructuredOutput(
  value: unknown,
  schema: Record<string, unknown>,
  onCompileError?: (message: string) => void
): StructuredValidationResult {
  const validated = validateJsonSchema(value, schema, onCompileError);
  return validated.valid ? validateMetricRecords(value) : validated;
}

/**
 * Whether `value` is an output `node` may leave: its `output_format`, then, on each property
 * that holds engine asks, the ask rules a JSON Schema cannot express (a reserved or repeated
 * option id, a recommendation of a missing option, a repeated name). Every gate that accepts a
 * node's output calls this, so a bad ask fails the node that wrote it, while its agent can
 * still correct it. An ordinary property that happens to be named `asks` is not recorded on
 * the node and stays the author's.
 */
export function validateNodeOutput(
  node: Pick<AuthoredDagNode, 'output_format'>,
  value: unknown,
  onCompileError?: (message: string) => void
): StructuredValidationResult {
  const validated = validateStructuredOutput(value, node.output_format ?? {}, onCompileError);
  if (!validated.valid || !isRecord(value)) return validated;
  const errors = Object.entries(readEngineAsks(node) ?? {}).flatMap(([field, declaration]) => {
    const parsed = parseItemAsks(value[field], declaration);
    return 'problems' in parsed ? parsed.problems.map(problem => `/${field}: ${problem}`) : [];
  });
  return errors.length === 0 ? validated : { valid: false, errors };
}

/** The schema check alone, for a value that is not a node's output: a tool call's input. */
export function validateJsonSchema(
  value: unknown,
  schema: Record<string, unknown>,
  onCompileError?: (message: string) => void
): StructuredValidationResult {
  let validate: ValidateFunction;
  try {
    validate = compiledValidator(schema);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    onCompileError?.(message);
    // Can't validate → don't block. The net only covers compilable schemas.
    return { valid: true };
  }

  if (!validate(value)) return { valid: false, errors: formatSchemaErrors(validate.errors) };
  return { valid: true };
}

/**
 * `metrics` is a reserved top-level output key: whatever the author's schema declares,
 * its records must match the engine's metric record shape, so no node can store a
 * record `queryMetrics` would have to guess about. Errors use ajv's `path: message`
 * form, rooted at `/metrics`.
 */
function validateMetricRecords(value: unknown): StructuredValidationResult {
  if (typeof value !== 'object' || value === null || !Object.hasOwn(value, 'metrics')) {
    return { valid: true };
  }
  const parsed = metricOutputSchema.safeParse(value);
  if (parsed.success) return { valid: true };
  return {
    valid: false,
    errors: parsed.error.issues.map(
      issue => `/${issue.path.map(String).join('/')}: ${issue.message}`
    ),
  };
}

/** `: <description>` of a JSON Schema object, or nothing when it has none. */
function schemaDescription(schema: unknown): string {
  if (schema === null || typeof schema !== 'object' || !('description' in schema)) return '';
  return typeof schema.description === 'string' ? `: ${schema.description}` : '';
}

/**
 * Render ajv errors as `path: message` lines for reask prompts and logs.
 * `instancePath` is empty for a root-level failure (e.g. a missing top-level
 * required field), rendered as `(root)`. An additional-property error carries the
 * object's description when it has one: that is where a schema says what to write
 * instead (an ask of a workflow that declares its options names them there).
 * Returns a single generic line when ajv reports a failure with no error detail
 * (shouldn't happen with `allErrors`).
 */
function formatSchemaErrors(errors: ErrorObject[] | null | undefined): string[] {
  if (!errors || errors.length === 0) {
    return ['value does not match the declared schema'];
  }
  return errors.map(e => {
    const path = e.instancePath && e.instancePath.length > 0 ? e.instancePath : '(root)';
    const detail = e.params?.missingProperty
      ? `${e.message} ('${String(e.params.missingProperty)}')`
      : e.params?.additionalProperty
        ? `${e.message} ('${String(e.params.additionalProperty)}')${schemaDescription(e.parentSchema)}`
        : Array.isArray(e.params?.allowedValues)
          ? `${e.message} (${(e.params.allowedValues as unknown[]).map(String).join(', ')})`
          : (e.message ?? 'invalid');
    return `${path}: ${detail}`;
  });
}
