/**
 * Strict resolution for `$nodeId.output.<path>` references (no-silent-drop).
 *
 * Shared by both consumers — prompt/script substitution (`substituteNodeOutputRefs`
 * in dag/references) and `when:` evaluation (`resolveOutputRef` in condition-evaluator)
 * — so the contract is identical in both.
 *
 * A path is one or more object-field segments; a single field is a depth-1 path.
 * Resolution for a known producer, in order:
 *   1. Producer skipped or pending → THROW 'producer-not-run'.
 *   2. Producer failed → THROW 'producer-failed' (#2713). A failed producer's leftover
 *      output is never trusted, however JSON-shaped or non-empty it looks.
 *   3. Producer has `declaredOutputPaths` (explicit properties, including composed schemas): every
 *      prefix of the path must be declared, else THROW 'not-in-schema' naming the first
 *      undeclared segment.
 *   4. Read the object: `structuredOutput` when it is an object, else the output text
 *      parsed as JSON. No object at all → THROW 'unparseable' (#2456 — a declared schema
 *      is never quieter than no schema). The reason is 'truncated' when the persisted
 *      copy was clipped (see utils/output-truncation.ts) and 'array-aggregate' for a
 *      fan-out array, because each needs different advice.
 *   5. Walk the segments over OWN properties only:
 *        parent is not an object                       → THROW 'non-object-intermediate'
 *        key absent, declared contract                 → '' (declared optional)
 *        key absent, structured payload, no contract,
 *          single field                                → '' (legacy leniency)
 *        key absent otherwise                          → THROW 'missing-key'
 *        value null, declared contract                 → '' (declared optional / explicit null)
 *        otherwise                                     → the value
 *
 * The whole-text `$node.output` form (no `.field`) is never routed through THIS
 * function — but it is no longer unconditionally lenient: every caller (#2713) now
 * guards it, before ever reading the producer's output, through `assertProducerNotFailed`
 * below — the same `state === 'failed'` case this function guards for the fielded form,
 * as one shared function every caller routes through (#2722), replacing the enumeration
 * of independently-worded call sites that each had to remember the check.
 *
 * The UNKNOWN-node case (`$typo.output.field` where nothing in the outputs map
 * resolves — a typo, or a real node that has not run before the reference) is
 * handled by the callers, not `resolveNodeOutputField` — they own the outputs map.
 * A `.field` ref to such an id throws `OutputRefError('unknown-node')` there, so it
 * fails the consuming node loudly, consistent with the strict field posture above;
 * a whole-text `$typo.output` to an unresolved id stays lenient ('') on the
 * long-documented prompt/script surfaces. `until_bash` opts into a required-output
 * policy at its substitution call sites because an empty fallback would decide loop
 * completion. See `similarNodeIds`.
 */
import { INPUTS_SCOPE } from './reference-scopes';
import { z } from 'zod';
import type { NodeOutput } from './schemas';
import { findSimilar } from './utils/fuzzy-match';
import { hasTruncationMarker } from './utils/output-truncation';

// ---------------------------------------------------------------------------
// Workflow values (#2637)
// ---------------------------------------------------------------------------

/**
 * A workflow value: any JSON-compatible logical value (string, number, boolean,
 * null, array, object). This is the type `with:` maps, `inputs:` defaults, and
 * whole-value bindings carry — `undefined` is rejected (a binding either has a
 * value or fails loudly; it is never silently absent).
 */
export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value) as unknown;
    return (
      (proto === Object.prototype || proto === null) && Object.values(value).every(isJsonValue)
    );
  }
  return false;
}

/**
 * Deliberately NOT `z.json()`: zod's built-in recursive JSON schema blows the
 * stack when @hono/zod-openapi walks it for spec generation (the engine's
 * workflow schemas are embedded in server route schemas). A refined `unknown`
 * validates the same value set — rejects `undefined`, non-finite numbers, and
 * non-plain objects like Date — while serializing to OpenAPI as an
 * unconstrained value, which is exactly what "any JSON value" means there.
 * The explicit `z.ZodType<JsonValue>` annotation (through the checked guard)
 * is the project's sanctioned recursive-type escape hatch — structural drift
 * between the guard and the type is a compile error at the cast site.
 */
export const jsonValueSchema: z.ZodType<JsonValue> = z.unknown().refine(isJsonValue, {
  message: 'must be a JSON-compatible value (string, number, boolean, null, array, or object)',
}) as unknown as z.ZodType<JsonValue>;

/**
 * THE deterministic value→text rule (#2637): embedding a workflow value in
 * surrounding text uses exactly one representation — strings raw, everything
 * else canonical JSON text.
 *
 * One line on purpose: for the non-string JSON types, `String(number|boolean)`
 * is byte-identical to `JSON.stringify` (JSON has no NaN/Infinity), and null,
 * arrays, and objects have only their JSON form — so a single `JSON.stringify`
 * covers them all. Callers that need bash escaping or unquoted numerics decide
 * that at the call site; this rule owns only the text.
 *
 * The `?? ''` covers the values JSON.stringify cannot represent (undefined,
 * symbols, functions) — unreachable from parsed JSON, kept as the same
 * defensive empty the pre-extraction call sites had.
 */
export function canonicalValueText(value: unknown): string {
  return typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
}

/**
 * The one shape of a `$nodeId.output` reference — shared with the loader's
 * dangling-ref scan. Scanners build their own RegExp from this source (a
 * `g`-flagged instance carries mutable lastIndex and must not be shared).
 */
export const OUTPUT_REF_SOURCE = String.raw`\$([a-zA-Z_][a-zA-Z0-9_-]*)\.output`;

/**
 * The prior-iteration form of the same reference, used inside loop and loop_group
 * bodies. Kept beside OUTPUT_REF_SOURCE so every ref grammar has one home. The two
 * are disjoint: `$LOOP_PREV.<id>.output` does not match OUTPUT_REF_SOURCE, so a
 * consumer that must see both (the include expander's rewrite, the validator's
 * quoting lint) has to look for both.
 */
export const LOOP_PREV_OUTPUT_REF_SOURCE = String.raw`\$LOOP_PREV\.([a-zA-Z_][a-zA-Z0-9_-]*)\.output`;

/** One object-field segment of an output path. */
export const OUTPUT_FIELD_SOURCE = String.raw`[a-zA-Z_][a-zA-Z0-9_]*`;

export const OUTPUT_PATH_SOURCE = `${OUTPUT_FIELD_SOURCE}(?:\\.${OUTPUT_FIELD_SOURCE})*`;

/** Current-output form, with capture 1 = node id and capture 2 = optional field path. */
export const CURRENT_OUTPUT_PATH_SOURCE = `${OUTPUT_REF_SOURCE}(?:\\.(${OUTPUT_PATH_SOURCE}))?`;

/** Prior-iteration form, with capture 1 = node id and capture 2 = optional field path. */
export const PRIOR_OUTPUT_PATH_SOURCE = `${LOOP_PREV_OUTPUT_REF_SOURCE}(?:\\.(${OUTPUT_PATH_SOURCE}))?`;

// After a field path, indexing, optional chaining, wildcards and malformed segments
// would read as deeper access the grammar does not support. Anything else is literal
// text: a sentence-ending dot, markdown emphasis (`**$x.output.f**`), a call-like
// `(note)`. A whole-output ref is never followed by path syntax, so text after it is
// always literal, as it was before nested paths.
const UNSUPPORTED_PATH_CONTINUATION_SOURCE = String.raw`(?:\.(?=[\w.*\[])|\[|\?\.)`;

/**
 * The canonical text of an output reference, for messages about a reference that was
 * parsed into parts (a `when:` atom, `returns.outcome`). Template scanners already hold
 * the matched text and use that instead.
 */
export function outputRefText(
  nodeId: string,
  field: string | undefined,
  scope: 'current' | 'prior' = 'current'
): string {
  const prefix = scope === 'prior' ? '$LOOP_PREV.' : '$';
  return `${prefix}${nodeId}.output${field !== undefined ? `.${field}` : ''}`;
}

/** Reject unsupported path continuations before any valid prefix can be substituted. */
export function assertSupportedOutputRefs(text: string): void {
  const refs = new RegExp(`${CURRENT_OUTPUT_PATH_SOURCE}|${PRIOR_OUTPUT_PATH_SOURCE}`, 'g');
  const continuation = new RegExp(`^${UNSUPPORTED_PATH_CONTINUATION_SOURCE}`);
  for (const match of text.matchAll(refs)) {
    if (match[1] === INPUTS_SCOPE) continue;
    // Groups 2 and 4 are the field path of the current and prior forms.
    if (match[2] === undefined && match[4] === undefined) continue;
    const end = match.index + match[0].length;
    if (!continuation.test(text.slice(end))) continue;
    const reference = text.slice(match.index).split(/\s/)[0];
    throw new Error(
      `Unsupported output reference '${reference}': use '$node.output[.a.b]' or '$LOOP_PREV.node.output[.a.b]' with object-field dots only; indexing, wildcards, and expressions are unsupported.`
    );
  }
}

/**
 * The one shape of a declared-input NAME — `with:` keys, `inputs:` keys, and the
 * `<name>` of a `$INPUTS.<name>` reference all share it. Lives here beside
 * OUTPUT_REF_SOURCE so every ref grammar has one home; schemas/node-bindings re-exports
 * it for the schema-side validators.
 */
export const INPUT_NAME_SOURCE = String.raw`[a-zA-Z_][a-zA-Z0-9_-]*`;

/** The `$INPUTS.<name>` reference, the name in group 1. */
export const INPUT_REF_SOURCE = String.raw`\$${INPUTS_SCOPE}\.(${INPUT_NAME_SOURCE})`;

/**
 * Every `$INPUTS.<name>` reference in a text, the name in group 1. Global, so use it with
 * `matchAll` or `replace`; `exec` and `test` would carry `lastIndex` between calls.
 */
export const INPUTS_REF = new RegExp(INPUT_REF_SOURCE, 'g');

/** Anchored whole-value form: the ENTIRE (trimmed) string is one `$INPUTS.<name>` ref. */
const WHOLE_INPUTS_REF_PATTERN = new RegExp(`^${INPUT_REF_SOURCE}$`);

/**
 * Parse a string that is exactly one whole `$INPUTS.<name>` reference (after
 * trimming) to its input name, or undefined for anything else. The `$INPUTS`
 * sibling of {@link parseWholeOutputRef}: binding value positions use both to
 * decide "forward the logical value" vs "splice text into a template".
 */
export function parseWholeInputsRef(text: string): string | undefined {
  return WHOLE_INPUTS_REF_PATTERN.exec(text.trim())?.[1];
}

/**
 * Whether one implicitly forwarded pack setting (see ComposedNodeMeta.forwarded) is
 * absent from the run, so its receiver leaves it unset instead of failing as an unknown
 * input. `forwarded` lists only those implicit forwards: an explicit binding of an
 * absent input is not one of them and still fails.
 */
export function isAbsentInputForward(
  name: string,
  value: JsonValue,
  inputs: InputScope,
  forwarded: readonly string[]
): boolean {
  return (
    forwarded.includes(name) &&
    typeof value === 'string' &&
    parseWholeInputsRef(value) === name &&
    !Object.hasOwn(inputs.values, name)
  );
}

/**
 * One reference grammar a template can contain, and how to resolve it (#4046). `pattern`
 * is sticky and starts with `\$`. `resolve` returns the replacement text, or undefined to
 * leave the match to a later token at the same `$`.
 */
export interface TemplateToken {
  readonly pattern: RegExp;
  readonly resolve: (match: RegExpExecArray) => string | undefined;
}

export function templateToken(source: string, resolve: TemplateToken['resolve']): TemplateToken {
  return { pattern: new RegExp(source, 'y'), resolve };
}

/**
 * Resolve a template's references in one left-to-right scan (#4046). At each `$` the first
 * token that resolves wins, and scanning resumes after the reference, so a substituted
 * value (a run message, an issue body, an upstream output) is inserted verbatim and never
 * read as template syntax. Token order is precedence between grammars that can match at the
 * same `$`.
 */
export function substituteTemplate(template: string, tokens: readonly TemplateToken[]): string {
  let result = '';
  let copied = 0;
  let at = template.indexOf('$');
  while (at !== -1) {
    let next = at + 1;
    for (const { pattern, resolve } of tokens) {
      pattern.lastIndex = at;
      const match = pattern.exec(template);
      if (match === null) continue;
      const value = resolve(match);
      if (value === undefined) continue;
      result += template.slice(copied, at) + value;
      copied = next = at + match[0].length;
      break;
    }
    at = template.indexOf('$', next);
  }
  return result + template.slice(copied);
}

/** Which input names a workflow declares; `inputDeclaration` (workflow-inputs.ts) builds it. */
export interface InputDeclaration {
  readonly names: readonly string[];
  /** The workflow has no `inputs:`, so a name it does not declare is accepted too. */
  readonly open: boolean;
}

/** What `$INPUTS.<name>` reads in a run: the values, and the declaration they came from. */
export interface InputScope {
  readonly values: Readonly<Record<string, JsonValue>>;
  readonly declaration: InputDeclaration;
}

/** The runtime `$INPUTS.<name>` reference. A name without a value throws. */
export function inputRefToken(inputs: InputScope | undefined): TemplateToken {
  return templateToken(INPUT_REF_SOURCE, match =>
    canonicalValueText(resolveInputValue(match[1], inputs))
  );
}

/** The scope a node's own `with:` values are read in. They win over the run's inputs. */
export function withBoundInputs(
  inputs: InputScope,
  bound: Readonly<Record<string, JsonValue>> | undefined
): InputScope {
  return bound === undefined ? inputs : { ...inputs, values: { ...inputs.values, ...bound } };
}

/** The value of `$INPUTS.<name>`. Without a scope, nothing is declared and nothing has a value. */
export function resolveInputValue(
  name: string,
  inputs: InputScope = { values: {}, declaration: { names: [], open: true } }
): JsonValue {
  if (Object.hasOwn(inputs.values, name)) return inputs.values[name];
  throw new Error(missingInputMessage(name, inputs.declaration, Object.keys(inputs.values)));
}

/**
 * Why `$INPUTS.<name>` cannot be read, at load and in a run. `readable` are the names that
 * have a value where it is read, such as a node's own `with:` names.
 */
export function missingInputMessage(
  name: string,
  declaration: InputDeclaration,
  readable: readonly string[]
): string {
  if (declaration.names.includes(name))
    return (
      `Input '$INPUTS.${name}' is declared but has no value in this run. ` +
      "Pass a value when the run starts, or give the input a 'default:'."
    );
  const written = (names: readonly string[]): string =>
    names.map(candidate => `$INPUTS.${candidate}`).join(', ');
  const similar = similarNodeIds(name, new Set([...declaration.names, ...readable]));
  let hint = 'This run has no declared inputs.';
  if (similar.length > 0) hint = `Did you mean ${written(similar)}?`;
  else if (!declaration.open) hint = `Declared inputs: ${written(declaration.names) || 'none'}.`;
  else if (readable.length > 0) hint = `Available inputs: ${written(readable)}.`;
  const fix = declaration.open ? '' : " Correct the name, or declare it under 'inputs:'.";
  return `Unknown input '$INPUTS.${name}'. ${hint}${fix}`;
}

/** Anchored whole-value form: the ENTIRE (trimmed) string is one `$id.output[.path]` ref. */
const WHOLE_OUTPUT_REF_PATTERN = new RegExp(`^${CURRENT_OUTPUT_PATH_SOURCE}$`);

/**
 * Parse a string that is exactly one whole `$node.output[.path]` reference
 * (after trimming), or undefined when it is anything else — a literal, a
 * template with surrounding text, or not a ref at all. This is what lets a
 * binding value distinguish "pass the logical value through" from "splice text
 * into a template" without inventing a second ref grammar.
 */
export function parseWholeOutputRef(text: string): { nodeId: string; field?: string } | undefined {
  const m = WHOLE_OUTPUT_REF_PATTERN.exec(text.trim());
  if (!m) return undefined;
  return { nodeId: m[1], ...(m[2] !== undefined ? { field: m[2] } : {}) };
}

/**
 * `$<node>.execution.checkoutStart` (#3375): the checkout observation the engine recorded
 * when the producer's invocation started. It reads an engine-owned execution fact, never
 * producer output, and is valid only as a whole `with:` binding value. It is the only
 * `.execution` member; the grammar names it in full so nothing else parses as one.
 */
export const EXECUTION_CHECKOUT_REF_SOURCE = String.raw`\$([a-zA-Z_][a-zA-Z0-9_-]*)\.execution\.checkoutStart`;

const WHOLE_EXECUTION_CHECKOUT_REF_PATTERN = new RegExp(`^${EXECUTION_CHECKOUT_REF_SOURCE}$`);

/** The producer id of a string that is exactly one whole execution checkout reference. */
export function parseWholeExecutionCheckoutRef(text: string): string | undefined {
  return WHOLE_EXECUTION_CHECKOUT_REF_PATTERN.exec(text.trim())?.[1];
}

/**
 * Read the producer invocation's checkout start from the producer's own execution record
 * (live, or the persisted completion on resume). There is no fallback: a producer that
 * did not execute against the checkout has no start to read, and the consumer fails.
 */
export function resolveExecutionCheckoutStart(
  producer: NodeOutput | undefined,
  nodeId: string
): JsonValue {
  const ref = `$${nodeId}.execution.checkoutStart`;
  if (producer === undefined) {
    throw new Error(
      `'${ref}' references node '${nodeId}', which has not run before this reference. Add '${nodeId}' to depends_on.`
    );
  }
  const start = producer.execution?.invocation.checkoutStart;
  if (start === undefined) {
    throw new Error(
      producer.state === 'skipped' || producer.state === 'pending'
        ? `'${ref}' references node '${nodeId}', which did not run, so it has no checkout start.`
        : `'${ref}' references node '${nodeId}', whose execution record carries no checkout start. ` +
            'Only prompt, command, bash, script, and loop nodes record one, and runs recorded before this field existed have none.'
    );
  }
  return start as JsonValue;
}

/**
 * Thrown when a `$nodeId.output.field` reference cannot be honored under the
 * no-silent-drop contract. Propagates to fail the consuming node (both call
 * sites run inside runLayers' per-node try/catch).
 */
export type OutputRefErrorReason =
  | 'not-in-schema'
  | 'unparseable'
  | 'truncated'
  | 'array-aggregate'
  | 'non-object-intermediate'
  | 'missing-key'
  | 'producer-not-run'
  | 'producer-failed'
  | 'unknown-node';

export interface OutputRefErrorDetails {
  /** The reference as the author wrote it, e.g. `$LOOP_PREV.work.output.a.b`. */
  reference: string;
  /** The path segment that failed, when the reason concerns one segment of a nested path. */
  segment?: string;
  /** Nearby known node ids for a did-you-mean hint (only used by 'unknown-node'). */
  candidates?: readonly string[];
}

export class OutputRefError extends Error {
  constructor(
    public readonly nodeId: string,
    public readonly field: string,
    public readonly reason: OutputRefErrorReason,
    details: OutputRefErrorDetails
  ) {
    super(OutputRefError.messageFor(nodeId, field, reason, details));
    this.name = 'OutputRefError';
  }

  private static messageFor(
    nodeId: string,
    pathField: string,
    reason: OutputRefErrorReason,
    { reference: ref, segment, candidates = [] }: OutputRefErrorDetails
  ): string {
    const field = segment ?? pathField;
    // A reason about the whole reference names a dotted path as a path; one about a
    // single segment names that segment as a field.
    const isPath = segment === undefined && pathField.includes('.');
    const noun = isPath ? 'path' : 'field';
    const named = isPath ? `path '${pathField}'` : `'${field}'`;
    const subject = `${noun} '${field}'`;
    switch (reason) {
      case 'not-in-schema':
        return `'${ref}' references ${subject}, which is not declared in node '${nodeId}'s output_format schema. Add '${field}' to the schema (and mark it optional if it can be absent), or fix the reference.`;
      case 'unparseable':
        return `'${ref}' references ${subject}, but node '${nodeId}'s output is not a JSON object, so the ${noun} cannot be read. Emit JSON containing ${named}, or reference '$${nodeId}.output' (whole text) instead.`;
      case 'array-aggregate':
        return `'${ref}' references ${subject}, but node '${nodeId}' is a fan-out and its output is a JSON ARRAY of per-child results (a child that declares structured output contributes that value; a text-only child contributes its text as a string, even when the text looks like JSON), not an object — there is no ${named} on it and no producer prompt to change, because the array shape is fixed by the engine. Reference '$${nodeId}.output' (the whole array) and read it in a script node, which is also where a failed child's marker ({ archon_failed: true, error, status }) can be handled. See the fan_out docs.`;
      case 'truncated':
        return `'${ref}' references ${subject}, but node '${nodeId}'s persisted output was clipped at the event size cap and no longer parses as JSON. The node very likely emitted ${named} correctly — this surfaces on a resumed run, which reads the clipped copy rather than the original. Write the payload to a file under $ARTIFACTS_DIR and read it downstream, or shrink the node's output.`;
      case 'non-object-intermediate':
        return `'${ref}' cannot read segment '${field}' because its parent is not an object. Dot paths cannot traverse scalars or arrays.`;
      case 'missing-key':
        return `'${ref}' references ${subject}, but node '${nodeId}'s JSON output has no such key. Emit '${field}' in the output, or fix the reference.`;
      case 'producer-not-run':
        return `'${ref}' references ${subject}, but node '${nodeId}' did not run (skipped or pending), so it has no output to read. Guard this reference with a 'when:' condition, or fix the dependency.`;
      case 'producer-failed':
        return `'${ref}' references ${subject}, but node '${nodeId}' failed, so its output cannot be trusted. Guard this reference with a 'when:' condition, or fix the failure.`;
      case 'unknown-node': {
        const hint =
          candidates.length > 0
            ? ` Did you mean: ${candidates.map(c => `'${c}'`).join(', ')}?`
            : '';
        return `'${ref}' references node '${nodeId}', but no node with that id has produced output at this point — the id is either unknown (a typo) or belongs to a node that has not run before this reference.${hint} Fix the id, or ensure '${nodeId}' runs first (e.g. add it to depends_on).`;
      }
    }
  }
}

/**
 * Rank known producer ids by proximity to a mistyped node id, for the did-you-mean
 * hint in an 'unknown-node' `OutputRefError`. Returns up to 3 nearest ids (may be
 * empty when nothing is close). Owned here so both substitution seams
 * (`substituteNodeOutputRefs`, condition-evaluator's `resolveOutputRef`) build the
 * error identically.
 */
export function similarNodeIds(nodeId: string, knownIds: Iterable<string>): string[] {
  return findSimilar(nodeId, Array.from(knownIds));
}

export function declaredFieldsFromSchema(
  outputFormat: Record<string, unknown> | undefined
): string[] | undefined {
  const paths = declaredOutputPathsFromSchema(outputFormat);
  return paths === undefined ? undefined : rootOutputFields(paths);
}

// allOf adds constraints; an alternative constrains every result only when all
// its branches do. This checks explicit declarations without branch products.
function schemaGuarantees(
  schema: Record<string, unknown>,
  predicate: (schema: Record<string, unknown>) => boolean
): boolean {
  if (predicate(schema)) return true;
  return COMPOSITION_KEYWORDS.some(keyword => {
    const branches = schema[keyword];
    if (!Array.isArray(branches) || branches.length === 0) return false;
    const guarantees = (raw: unknown): boolean => {
      if (raw === false) return true;
      const branch = asPlainObject(raw);
      return branch !== undefined && schemaGuarantees(branch, predicate);
    };
    return keyword === 'allOf' ? branches.some(guarantees) : branches.every(guarantees);
  });
}

export function outputFieldConstraints(schema: Record<string, unknown>, field: string) {
  const propertyIsBoolean = (schema: Record<string, unknown>): boolean => {
    const property = asPlainObject(asPlainObject(schema.properties)?.[field]);
    return (
      property !== undefined && schemaGuarantees(property, schema => schema.type === 'boolean')
    );
  };
  const requiresBooleanType = (schema: Record<string, unknown>, composed: boolean): boolean => {
    composed ||= COMPOSITION_KEYWORDS.some(keyword => Array.isArray(schema[keyword]));
    if (typeof schema.type === 'string' && schema.type !== 'boolean') return true;
    if (composed && Array.isArray(schema.type) && !schema.type.includes('boolean')) return true;
    return COMPOSITION_KEYWORDS.some(keyword => {
      const branches = schema[keyword];
      return (
        Array.isArray(branches) &&
        (keyword !== 'allOf' ||
          branches.some(raw => {
            const branch = asPlainObject(raw);
            return branch !== undefined && requiresBooleanType(branch, true);
          }))
      );
    });
  };
  const fieldRequiresBooleanType = (schema: Record<string, unknown>, composed = false): boolean => {
    composed ||= COMPOSITION_KEYWORDS.some(keyword => Array.isArray(schema[keyword]));
    const property = asPlainObject(asPlainObject(schema.properties)?.[field]);
    if (property !== undefined && requiresBooleanType(property, composed)) return true;
    return COMPOSITION_KEYWORDS.some(keyword => {
      const branches = schema[keyword];
      return (
        Array.isArray(branches) &&
        (keyword !== 'allOf' ||
          branches.some(raw => {
            const branch = asPlainObject(raw);
            return branch !== undefined && fieldRequiresBooleanType(branch, true);
          }))
      );
    });
  };
  return {
    object: schemaGuarantees(schema, schema => schema.type === 'object'),
    required: schemaGuarantees(
      schema,
      schema => Array.isArray(schema.required) && schema.required.includes(field)
    ),
    boolean: schemaGuarantees(schema, propertyIsBoolean),
    requiresBooleanType: fieldRequiresBooleanType(schema),
  };
}

/**
 * Every declared object-field path of a producer's output, stored on
 * `NodeOutput.declaredOutputPaths` when it completes. A single-field reference is a
 * depth-1 path. `undefined` means the schema has neither root properties nor root composition
 * and is read schemaless. An empty array is a strict contract with no declared paths.
 */
export const declaredOutputPathsSchema = z.array(z.array(z.string()).min(1));
export type DeclaredOutputPaths = z.infer<typeof declaredOutputPathsSchema>;

export const COMPOSITION_KEYWORDS = ['allOf', 'anyOf', 'oneOf'] as const;

export function declaredOutputPathsFromSchema(
  outputFormat: Record<string, unknown> | undefined
): DeclaredOutputPaths | undefined {
  if (
    outputFormat === undefined ||
    (asPlainObject(outputFormat.properties) === undefined &&
      !COMPOSITION_KEYWORDS.some(keyword => Array.isArray(outputFormat[keyword])))
  ) {
    return undefined;
  }
  const paths = new Map<string, string[]>();
  const visit = (schema: Record<string, unknown>, prefix: string[]): void => {
    const type = schema.type;
    if (
      prefix.length > 0 &&
      type !== undefined &&
      type !== 'object' &&
      !(Array.isArray(type) && type.includes('object'))
    ) {
      return;
    }
    for (const [key, raw] of Object.entries(asPlainObject(schema.properties) ?? {})) {
      const path = [...prefix, key];
      paths.set(JSON.stringify(path), path);
      const child = asPlainObject(raw);
      if (child !== undefined) visit(child, path);
    }
    for (const keyword of COMPOSITION_KEYWORDS) {
      const branches = schema[keyword];
      if (!Array.isArray(branches)) continue;
      for (const raw of branches) {
        const branch = asPlainObject(raw);
        if (branch !== undefined) visit(branch, prefix);
      }
    }
  };
  visit(outputFormat, []);
  return [...paths.values()];
}

/**
 * The top-level fields of a path contract. Persisted as `declared_fields` beside
 * `declared_output_paths`, because older binaries opening the same database read only
 * the former.
 */
export function rootOutputFields(paths: DeclaredOutputPaths): string[] {
  return paths.flatMap(path => (path.length === 1 ? path : []));
}

/** Read a legacy `declared_fields` projection as the depth-1 path contract it was. */
export function outputPathsFromRootFields(fields: readonly string[]): DeclaredOutputPaths {
  return fields.map(field => [field]);
}

export function assertDeclaredOutputPath(
  paths: DeclaredOutputPaths,
  nodeId: string,
  field: string,
  reference: string
): void {
  const segments = field.split('.');
  for (let depth = 1; depth <= segments.length; depth++) {
    if (
      !paths.some(
        path => path.length === depth && path.every((segment, index) => segment === segments[index])
      )
    ) {
      throw new OutputRefError(nodeId, field, 'not-in-schema', {
        reference,
        segment: segments[depth - 1],
      });
    }
  }
}

/**
 * Distinguish "the producer emitted no JSON" from "the JSON it emitted was clipped
 * before persistence". Same failure to parse, opposite advice to the author: the
 * first means fix the producer, the second means the producer was already right and
 * a resumed run is reading a clipped copy.
 */
function unparseableReason(output: string): OutputRefErrorReason {
  if (hasTruncationMarker(output)) return 'truncated';
  // A fan-out aggregate parses fine — it is simply an array, which `asPlainObject` rejects.
  // Reporting that as 'unparseable' told the author to "emit JSON containing 'x'" from a
  // producer they cannot change, since the engine fixes the array shape. Failing loudly
  // here is correct (a failed slot's { archon_failed, error, status } marker must never
  // be consumed as data); only the advice was wrong.
  try {
    if (Array.isArray(JSON.parse(output) as unknown)) return 'array-aggregate';
  } catch {
    // fall through — genuinely unparseable
  }
  return 'unparseable';
}

export type FieldResolution = { kind: 'value'; value: unknown } | { kind: 'empty' };

/** Strip a single markdown code fence (```json … ```) some models/scripts wrap JSON in. */
const FENCE_RE = /^[\s\S]*?```(?:json)?\s*\n([\s\S]*?)\n\s*```[\s\S]*$/;

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseOutputObject(text: string): Record<string, unknown> | undefined {
  if (!text) return undefined;
  let candidate = text;
  const fenceMatch = FENCE_RE.exec(candidate);
  if (fenceMatch?.[1]) candidate = fenceMatch[1];
  try {
    return asPlainObject(JSON.parse(candidate));
  } catch {
    return undefined;
  }
}

/**
 * Resolve `field` against a producer's `NodeOutput`. Returns the raw field value
 * (callers stringify per their context), signals an intended empty, or throws
 * `OutputRefError` for the strict cases. See the module doc for the full table.
 */
export function resolveNodeOutputField(
  nodeOutput: NodeOutput,
  nodeId: string,
  field: string,
  reference: string
): FieldResolution {
  // A producer that did not run (skipped) or has not settled (pending) has no
  // output to read a field from. Surface that directly rather than letting it
  // fall through to the schemaless path and throw the misleading "not a JSON
  // object" error on its empty output.
  if (nodeOutput.state === 'skipped' || nodeOutput.state === 'pending') {
    throw new OutputRefError(nodeId, field, 'producer-not-run', { reference });
  }

  // A failed producer never resolves a field, however JSON-shaped its leftover
  // output looks (#2713): a loop_group's failure paths carry the last completed
  // iteration's real, often-valid-JSON text, which would otherwise be read here
  // as if the group had succeeded — the same class of bug #2696/#2710 fixed for
  // the `{ from, if_skipped }` binding directive.
  if (nodeOutput.state === 'failed') {
    throw new OutputRefError(nodeId, field, 'producer-failed', { reference });
  }

  // The declared contract authorizes the whole path before any value is read.
  const paths = nodeOutput.declaredOutputPaths;
  if (paths !== undefined) assertDeclaredOutputPath(paths, nodeId, field, reference);

  // Prefer the parsed payload; fall back to parsing the JSON-serialized output. The
  // fallback covers schemaless producers, older rows that predate `structuredOutput`,
  // and resumes of runs persisted before `structured_output` rode along in
  // `node_completed` events (#2637).
  const structured = asPlainObject(nodeOutput.structuredOutput);
  const root = structured ?? parseOutputObject(nodeOutput.output);
  // No parseable object at all is never a declared-optional field: a declared schema
  // must fail exactly as loudly as no schema (#2456). Otherwise a `workflow:` node,
  // whose declared paths are the child's `returns:` projection (#2453), would turn
  // every declared field into ''.
  if (root === undefined) {
    throw new OutputRefError(nodeId, field, unparseableReason(nodeOutput.output), { reference });
  }

  const segments = field.split('.');
  // Under a declared contract an absent key is a declared-optional field. A structured
  // payload with no contract (legacy rows, an object schema without `properties`) stays
  // lenient for a single field, because nothing tells an optional field from a typo.
  const absentIsEmpty = paths !== undefined || (structured !== undefined && segments.length === 1);
  return resolveOutputPath(
    root,
    segments,
    nodeId,
    field,
    reference,
    absentIsEmpty,
    paths !== undefined
  );
}

function resolveOutputPath(
  root: Record<string, unknown>,
  segments: readonly string[],
  nodeId: string,
  field: string,
  reference: string,
  absentIsEmpty: boolean,
  declared: boolean
): FieldResolution {
  let value: unknown = root;
  for (const segment of segments) {
    const object = asPlainObject(value);
    if (object === undefined) {
      throw new OutputRefError(nodeId, field, 'non-object-intermediate', { reference, segment });
    }
    if (!Object.hasOwn(object, segment)) {
      if (absentIsEmpty) return { kind: 'empty' };
      throw new OutputRefError(nodeId, field, 'missing-key', { reference, segment });
    }
    value = object[segment];
    // Required fields were validated present, so a declared null is an optional value
    // left empty, at any depth.
    if (declared && (value === undefined || value === null)) return { kind: 'empty' };
  }
  return { kind: 'value', value };
}

/**
 * Guard the whole-text `$node.output` form against a failed producer's stale output
 * (#2696/#2710/#2713): a `loop_group`'s failure paths carry the last completed
 * iteration's real, often-valid-JSON output text, which must never be read as if the
 * producer had succeeded. Mirrors the `state === 'failed'` guard already built into
 * `resolveNodeOutputField` above for the fielded form, so every whole-text reader
 * routes through this one function instead of repeating the check (#2722), replacing
 * the KEEP-IN-SYNC enumeration this module doc used to carry. This is a runtime check,
 * not a type-level one — nothing stops a future caller from reading `nodeOutput.output`
 * directly without calling this function first; the value is having one place to route
 * through, not a compiler-enforced guarantee against bypass.
 *
 * `buildMessage` lets each caller keep its own wording — a binding directive names
 * `if_skipped`, a `when:` guard names the condition, and so on — only the
 * check-and-throw mechanism is shared.
 */
export function assertProducerNotFailed(
  nodeOutput: NodeOutput,
  buildMessage: (failed: Extract<NodeOutput, { state: 'failed' }>) => string
): void {
  if (nodeOutput.state === 'failed') {
    throw new Error(buildMessage(nodeOutput));
  }
}
