/**
 * Named inputs a node passes on: the `with:` value grammar of command and script nodes,
 * and the input-name rules every `with:` map and `$INPUTS.<name>` reference shares.
 */
import { INPUT_ENV_PREFIX } from '@archon/paths/credential-redaction';
import { z } from 'zod';
import { INPUT_NAME_SOURCE, jsonValueSchema, type JsonValue } from '../output-ref';

/**
 * Node-local binding directive (#2637) — the explicit form of a `with:` value on a
 * `command:`/`script:` node that reads an upstream output across a possibly-skipped
 * branch. `from` must be exactly one whole `$node.output[.a.b]` reference; when the
 * producer was skipped, the binding takes `if_skipped` instead — and without one, the
 * consuming node fails loudly (never a silent `''`).
 *
 * On command/script `with:` maps, a plain OBJECT value is ALWAYS parsed as this
 * directive (any other object shape is a load error naming both accepted forms) —
 * reserving the object position removes the literal-vs-directive grammar ambiguity
 * without a `$literal` escape. Include and `workflow:` `with:` maps also take JSON
 * object literals, so there only an object with exactly this shape is the directive
 * (#5760, {@link isBindingDirectiveShape}); any other object stays data. There is no
 * escape for passing a directive-shaped object as data.
 */
export const bindingDirectiveSchema = z.strictObject({
  from: z.string().min(1, "'from' must be a non-empty $node.output reference"),
  if_skipped: jsonValueSchema.optional(),
});

export type BindingDirective = z.infer<typeof bindingDirectiveSchema>;

/**
 * Typed-outputs directive: the `with:` value of a `script:` node that reads every
 * certified output of one `output_type` its own run has produced so far. The type is the
 * producer-declared `output_type`, matched exactly; it names outputs across loop
 * iterations and include boundaries, which no `$node.output` reference can.
 */
export const typedOutputsDirectiveSchema = z.strictObject({
  outputs: z.string().min(1, "'outputs' must be a non-empty output_type"),
  /**
   * The value the binding takes when a typed-output record of the run cannot be read.
   * Without it that fails the node. Data, like `if_skipped`: the reader's own code
   * decides what the value means. Null or an array, the shape a read delivers: the
   * value takes the directive's place in the `with:` map, where an object would be read
   * as a binding directive and a string as a reference.
   */
  if_unreadable: z
    .union([z.null(), z.array(jsonValueSchema)], {
      error: "'if_unreadable' must be null or an array",
    })
    .optional(),
});

export type TypedOutputsDirective = z.infer<typeof typedOutputsDirectiveSchema>;

/**
 * One certified output a typed-outputs binding delivers, in production order. A type
 * alias, not an interface, so a record is itself a `JsonValue`.
 */
export type TypedOutputRecord = {
  /** The producing node's id, as the flattened workflow names it. */
  node: string;
  /** The enclosing loop_group iterations, outermost first; empty at top level. */
  loop: { group: string; iteration: number }[];
  /** When the engine recorded the output (ISO-8601). */
  at: string;
  value: JsonValue;
};

export const nodeBindingsSchema = z.record(
  z.string(),
  z.union([jsonValueSchema, bindingDirectiveSchema])
);

/**
 * Runtime guard for a command/script `with:` value: loader-validated maps only ever
 * hold a directive in object position, but programmatic definitions bypass the
 * loader, so the executor re-checks the discriminating shape before trusting it.
 */
export function isBindingDirective(value: unknown): value is BindingDirective {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as Record<string, unknown>).from === 'string'
  );
}

/**
 * Whether an include's or `workflow:` node's `with:` value is a binding directive
 * (#5760). Those maps also carry object literals, so the loose {@link isBindingDirective}
 * check would misread `{ from: 'alice', to: 'bob' }`: only the strict shape counts, the
 * same one the loader validates.
 */
export function isBindingDirectiveShape(value: unknown): value is BindingDirective {
  return bindingDirectiveSchema.safeParse(value).success;
}

/** Whether a `with:` value is a typed-outputs directive: an object carrying `outputs`. */
export function isTypedOutputsDirective(value: unknown): value is TypedOutputsDirective {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.hasOwn(value, 'outputs')
  );
}

/**
 * Identifier grammar for an include input name.
 *
 * Shared deliberately with every `$INPUTS.<name>` reference pattern (include-expander,
 * and the template token and whole-ref parser in output-ref), which all build from this
 * source. They encode the identical concept and the drift between them is
 * one-directional and silent: loosening this validator alone would
 * let `with: {my.key: v}` pass while `$INPUTS.my.key` matches only `$INPUTS.my`, leaving
 * `.key` as trailing literal text in the prompt. (The reverse drift fails loudly at load,
 * because the matching `with:` key would be rejected here.) Sharing one source removes the
 * dangerous direction. This is scoped to that family only — the similar-looking node-id
 * grammar elsewhere in the tree encodes a different concept and stays separate.
 *
 * The source itself lives in output-ref.ts beside OUTPUT_REF_SOURCE (one home for
 * every ref grammar); re-exported here so schema-side validators keep their import.
 */
export { INPUT_NAME_SOURCE };
/**
 * Whether a name can be an input's. `__proto__` fits the grammar but is refused: assigning it
 * to a plain object sets the prototype, so the input would vanish.
 */
export const INPUT_NAME_PATTERN = new RegExp(`^(?!__proto__$)${INPUT_NAME_SOURCE}$`);
/** {@link INPUT_NAME_PATTERN} in words, for the message that refuses a name. */
export const INPUT_NAME_RULE =
  "a name must start with a letter or underscore, contain only letters, digits, underscores, and hyphens, and not be '__proto__'";

/**
 * Env-var key an input name is delivered under to bash/script sub-run nodes (#2470):
 * {@link INPUT_ENV_PREFIX} + UPPER_SNAKE(name) (hyphens → underscores, uppercased). Because `-` and
 * `_` both fold to `_`, two distinct names (`foo-bar`, `foo_bar`) can collide on one
 * env key — the loader rejects that at load time (all names for one workflow are
 * visible there). Bash and script bodies read the variable; exec-input-references.ts says
 * what `$INPUTS.<name>` does in them.
 */
export function inputEnvKey(name: string): string {
  return `${INPUT_ENV_PREFIX}${name.replace(/-/g, '_').toUpperCase()}`;
}
