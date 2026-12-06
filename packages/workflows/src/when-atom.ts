/**
 * The one parser for a `when:` expression and its ATOMS — the smallest complete
 * comparison an expression is built from (`$ref.path <op> <literal>`).
 *
 * Every consumer that needs to know which nodes, inputs and fields a `when:` references
 * reads this parser's atoms, so a quoted right-hand side is a literal everywhere:
 *   - `condition-evaluator.ts` EVALUATES atoms at run time;
 *   - `loader/dag-references.ts` VALIDATES them at load time (#2566);
 *   - `include/output-refs.ts` renames the ids they reference when a block is inlined.
 *
 * Grammar (compound expressions are split into atoms by {@link whenAtoms}):
 *   $nodeId.output            — whole output text of a node
 *   $nodeId.output.a.b        — an object-field path of a node's JSON output
 *   $nodeId.field             — shorthand for the line above (cannot nest)
 *   $INPUTS.name              — a named workflow input (#2470)
 *   $LOOP_PREV.node.output    — prior loop-group body output (loop context only)
 *   <op> is == != <= >= < >, RHS is a single-quoted literal or a bare
 *   number/boolean. A numeric operator (<= >= < >) needs an RHS that parses as a
 *   finite number, quoted or not; anything else could never compare true.
 */
import {
  assertSupportedOutputRefs,
  INPUT_NAME_SOURCE,
  OUTPUT_FIELD_SOURCE,
  OUTPUT_PATH_SOURCE,
} from './output-ref';

import { INPUTS_SCOPE } from './reference-scopes';

/**
 * Operators `when:` accepts, in regex-alternation order (`<=` before `<`, or the
 * shorter operator would win and leave a stray `=` on the right-hand side).
 * The pattern below is built from this list so the type and the grammar cannot drift.
 */
const WHEN_OPERATORS = ['==', '!=', '<=', '>=', '<', '>'] as const;

export type WhenOperator = (typeof WHEN_OPERATORS)[number];

function isWhenOperator(value: string): value is WhenOperator {
  return (WHEN_OPERATORS as readonly string[]).includes(value);
}

/**
 * A numeric operator compares `parseFloat` of both sides. The RHS is a literal, so a
 * non-numeric one could never compare and would skip the node on every run; rejecting it
 * here makes the loader report it. Same `parseFloat` rule as the evaluator, so `'80'` and
 * `80` both qualify.
 */
function isComparableLiteral(operator: WhenOperator, expected: string): boolean {
  return operator === '==' || operator === '!=' || Number.isFinite(parseFloat(expected));
}

/** A node id may contain hyphens; a path segment (a JSON field name) may not. */
const NODE_ID_SOURCE = String.raw`[a-zA-Z_][a-zA-Z0-9_-]*`;
const PATH_SEGMENT_SOURCE = OUTPUT_FIELD_SOURCE;

const NESTED_SHORTHAND_WHEN_REF_PATTERN = new RegExp(
  String.raw`^\s*(\$(${NODE_ID_SOURCE})\.(${OUTPUT_FIELD_SOURCE})(?:\.${OUTPUT_FIELD_SOURCE})+)`
);

/**
 * Capture groups:
 *   1. inputName   — `$INPUTS.<name>` (the input branch; tried first)
 *   2. nodeId      — `$nodeId`
 *   3. segment1    — first path segment (`output` for canonical refs, else a shorthand field)
 *   4. segment2    — optional object-field path (when segment1 is `output`)
 *   5. operator
 *   6. quotedValue — single-quoted RHS literal (may be empty)
 *   7. unquotedValue — bare numeric or boolean RHS
 *
 * The input branch is first so `$INPUTS.mode` binds to the input scope. `$INPUTS.a.b`
 * fails that branch (an input name cannot carry a sub-field) and backtracks into the
 * node branch, where {@link parseWhenAtom} rejects the reserved id explicitly.
 *
 * `parseWhenAtom` is the API; callers that reach for the pattern are re-implementing it.
 */
const WHEN_ATOM_PATTERN = new RegExp(
  '^(?:' +
    String.raw`\$${INPUTS_SCOPE}\.(${INPUT_NAME_SOURCE})` +
    '|' +
    String.raw`\$(${NODE_ID_SOURCE})\.(${PATH_SEGMENT_SOURCE})(?:\.(${OUTPUT_PATH_SOURCE}))?` +
    ')' +
    String.raw`\s*(${WHEN_OPERATORS.join('|')})\s*` +
    String.raw`(?:'([^']*)'|(-?\d+(?:\.\d+)?|true|false))$`
);

const LOOP_PREV_PREFIX = '$LOOP_PREV.';

const LOOP_PREV_WHEN_ATOM_PATTERN = new RegExp(
  String.raw`^\$LOOP_PREV\.(${NODE_ID_SOURCE})\.output(?:\.(${OUTPUT_PATH_SOURCE}))?` +
    String.raw`\s*(${WHEN_OPERATORS.join('|')})\s*` +
    String.raw`(?:'([^']*)'|(-?\d+(?:\.\d+)?|true|false))$`
);

/** What the left-hand side of an atom refers to. */
export type WhenAtomRef =
  | {
      kind: 'node';
      nodeId: string;
      /** `undefined` for a whole-output `$node.output`; the field name otherwise. */
      field: string | undefined;
    }
  | {
      kind: 'loop_prev';
      nodeId: string;
      field: string | undefined;
    }
  | { kind: 'input'; name: string };

export interface WhenAtom {
  ref: WhenAtomRef;
  operator: WhenOperator;
  /** The right-hand literal, already unquoted. */
  expected: string;
  /** Where the left-hand reference is written, as `[start, end)` offsets into the parsed text. */
  refSpan: readonly [number, number];
}

interface Segment {
  /** The segment as written, untrimmed. */
  text: string;
  /** Offset of `text` in the string the split started from. */
  start: number;
}

/** Split on `sep` outside single-quoted regions, keeping each segment's offset. */
function splitSegments(expr: string, sep: string, base = 0): Segment[] {
  const parts: Segment[] = [];
  let start = 0;
  let inQuote = false;
  let i = 0;
  while (i < expr.length) {
    if (expr[i] === "'") {
      inQuote = !inQuote;
      i++;
    } else if (!inQuote && expr.startsWith(sep, i)) {
      parts.push({ text: expr.slice(start, i), start: base + start });
      i += sep.length;
      start = i;
    } else {
      i++;
    }
  }
  parts.push({ text: expr.slice(start), start: base + start });
  return parts;
}

/**
 * Split a string on a separator, but only when not inside single-quoted regions.
 * Returns at least one element (the full trimmed string if no split occurs).
 */
export function splitOutsideQuotes(expr: string, sep: string): string[] {
  return splitSegments(expr, sep).map(part => part.text.trim());
}

/**
 * Every atom string in a (possibly compound) `when:` expression, in source order.
 *
 * Flattens the `||` / `&&` structure away. Use {@link parseWhenExpression} to validate
 * syntax, read references, or preserve boolean structure.
 */
export function whenAtoms(expr: string): string[] {
  return splitOutsideQuotes(expr.trim(), '||').flatMap(clause => splitOutsideQuotes(clause, '&&'));
}

/**
 * Parse the full OR-of-AND expression before any values can short-circuit it. This is the
 * one answer to which nodes, inputs and fields a `when:` references: a quoted right-hand
 * side is a literal, whatever it looks like.
 */
export function parseWhenExpression(expr: string, allowLoopPrev = false): WhenAtom[][] | null {
  const clauses: WhenAtom[][] = [];
  for (const clause of splitSegments(expr, '||')) {
    const atoms: WhenAtom[] = [];
    for (const segment of splitSegments(clause.text, '&&', clause.start)) {
      const atom = parseWhenAtomInternal(segment.text, allowLoopPrev, segment.start);
      if (atom === null) return null;
      atoms.push(atom);
    }
    clauses.push(atoms);
  }
  return clauses;
}

/**
 * Rename the node ids an expression references, leaving its literals as written. An
 * expression that does not parse is returned unchanged; the loader reports it.
 */
export function renameWhenNodeRefs(
  expr: string,
  renameCurrent: (id: string) => string,
  renamePrior: (id: string) => string
): string {
  const clauses = parseWhenExpression(expr, true);
  if (clauses === null) return expr;
  let renamed = expr;
  // Last atom first, so earlier offsets stay valid as ids change length.
  for (const { ref, refSpan } of clauses.flat().reverse()) {
    if (ref.kind === 'input') continue;
    const idStart = refSpan[0] + (ref.kind === 'loop_prev' ? LOOP_PREV_PREFIX.length : 1);
    const id = ref.kind === 'loop_prev' ? renamePrior(ref.nodeId) : renameCurrent(ref.nodeId);
    renamed = renamed.slice(0, idStart) + id + renamed.slice(idStart + ref.nodeId.length);
  }
  return renamed;
}

/**
 * Why an expression {@link parseWhenExpression} rejected is unsupported, when the cause is
 * a reference form (indexing, wildcards, nested shorthand) rather than plain bad syntax.
 * Only the left-hand side of each atom is read: a quoted right-hand side is a literal.
 */
export function unsupportedWhenReference(expr: string): string | undefined {
  for (const atom of whenAtoms(expr)) {
    const quote = atom.indexOf("'");
    try {
      assertSupportedOutputRefs(quote < 0 ? atom : atom.slice(0, quote));
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    const shorthand = NESTED_SHORTHAND_WHEN_REF_PATTERN.exec(atom);
    if (shorthand?.[1] !== undefined && shorthand[2] !== undefined && shorthand[3] !== undefined) {
      const nodeId = shorthand[2];
      if (nodeId === INPUTS_SCOPE || nodeId === 'LOOP_PREV' || shorthand[3] === 'output') continue;
      return `Reference '${shorthand[1]}' uses nested shorthand; use canonical '.output' spelling for nested paths.`;
    }
  }
  return undefined;
}

/**
 * Parse one ordinary atom. Returns `null` when the text is not a well-formed atom — the loader rejects
 * malformed expressions and the evaluator fails closed when called directly.
 */
export function parseWhenAtom(expr: string): WhenAtom | null {
  return parseWhenAtomInternal(expr, false);
}

/** A reference as the parser matched it, from its dot-separated parts. */
function writtenRef(...parts: (string | undefined)[]): string {
  return parts.filter(part => part !== undefined).join('.');
}

function parseLoopPrevWhenAtom(expr: string, refStart: number): WhenAtom | null {
  const match = LOOP_PREV_WHEN_ATOM_PATTERN.exec(expr.trim());
  if (!match) return null;
  const [, nodeId, field, operator, quotedValue, unquotedValue] = match;
  const expected = quotedValue !== undefined ? quotedValue : unquotedValue;
  if (
    nodeId === undefined ||
    operator === undefined ||
    !isWhenOperator(operator) ||
    expected === undefined ||
    !isComparableLiteral(operator, expected)
  )
    return null;
  const refText = writtenRef('$LOOP_PREV', nodeId, 'output', field);
  return {
    ref: { kind: 'loop_prev', nodeId, field },
    operator,
    expected,
    refSpan: [refStart, refStart + refText.length],
  };
}

function parseWhenAtomInternal(expr: string, allowLoopPrev: boolean, base = 0): WhenAtom | null {
  const refStart = base + expr.length - expr.trimStart().length;
  if (allowLoopPrev) {
    const loopPrev = parseLoopPrevWhenAtom(expr, refStart);
    if (loopPrev !== null) return loopPrev;
  }
  const match = WHEN_ATOM_PATTERN.exec(expr.trim());
  if (!match) return null;

  const [, inputName, nodeId, segment1, segment2, operator, quotedValue, unquotedValue] = match;

  // Quoted RHS takes precedence; the unquoted alternative covers numbers and booleans.
  const expected = quotedValue !== undefined ? quotedValue : unquotedValue;
  if (operator === undefined || !isWhenOperator(operator) || expected === undefined) return null;
  if (!isComparableLiteral(operator, expected)) return null;

  const span = (refText: string): readonly [number, number] => [
    refStart,
    refStart + refText.length,
  ];
  if (inputName !== undefined) {
    return {
      ref: { kind: 'input', name: inputName },
      operator,
      expected,
      refSpan: span(writtenRef(`$${INPUTS_SCOPE}`, inputName)),
    };
  }

  if (nodeId === undefined || segment1 === undefined) return null;
  // Reached only by `$INPUTS.<a>.<b>` backtracking out of the input branch. No node can
  // carry the reserved id, so this is a malformed input ref, not a node reference.
  if (nodeId === INPUTS_SCOPE) return null;

  // Resolve the effective field, preserving canonical `$node.output[.field]` semantics
  // while also accepting the `$node.field` shorthand:
  //   - `$node.output`        → whole-output reference (field undefined)
  //   - `$node.output.field`  → field access on the output
  //   - `$node.field`         → shorthand, equivalent to `$node.output.field`
  // The shorthand form cannot carry a sub-field (`$node.field.sub` is rejected).
  if (nodeId === 'LOOP_PREV') return null;
  const refSpan = span(writtenRef(`$${nodeId}`, segment1, segment2));
  if (segment1 === 'output') {
    return { ref: { kind: 'node', nodeId, field: segment2 }, operator, expected, refSpan };
  }
  if (segment2 !== undefined) return null;
  return { ref: { kind: 'node', nodeId, field: segment1 }, operator, expected, refSpan };
}
