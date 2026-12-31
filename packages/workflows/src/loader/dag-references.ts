import { INPUTS_SCOPE } from '../reference-scopes';
import type { AuthoredDagNode, AuthoredNode } from '../schemas';
import {
  isAgentNode,
  isLoopNode,
  isLoopGroupNode,
  definedOutputPaths,
  isWaitNode,
  isIncludeDirective,
  collectLoopBodyNodeIds,
} from '../schemas';
import { isBindingDirectiveShape } from '../schemas/node-bindings';
import { attentionOptionSchema } from '../schemas/wait-node';
import {
  parseWhenExpression,
  splitOutsideQuotes,
  unsupportedWhenReference,
  type WhenAtom,
} from '../when-atom';
import {
  assertDeclaredOutputPath,
  assertSupportedOutputRefs,
  outputRefText,
  CURRENT_OUTPUT_PATH_SOURCE,
  PRIOR_OUTPUT_PATH_SOURCE,
  OUTPUT_REF_SOURCE,
  parseWholeOutputRef,
  COMPOSITION_KEYWORDS,
  declaredOutputPathsFromSchema,
  similarNodeIds,
} from '../output-ref';
import { retiredVariableProblem } from '../workflow-variables';
import { visitNodeTemplateSlots, type TemplateSurface } from '../template-walker';
import {
  COMPILED_LOOP_COMMAND,
  readComposedMeta,
  resolveIncludeOutputAliases,
  type IncludeCommandContent,
  type LoopWithCompiledCommand,
} from '../compiled-command';
import { z } from 'zod';
import { isRecord } from '@archon/paths/record';

// OUTPUT_REF_SOURCE (output-ref.ts) is the one shape of a `$nodeId.output` reference, shared
// with the binding-value whole-ref parser and the schema's directive validation. Every scanner
// builds its own RegExp from it, because a `g` regex carries mutable `lastIndex` and sharing a
// single instance across call sites is how that turns into skipped matches.

/**
 * Why a producer's WHOLE output cannot be compared to a literal in a `when:` (#2566),
 * or `null` when it can.
 *
 * Comparing a model's entire reply to an exact string is false the moment it writes a
 * sentence instead of a token — and the node is then skipped with no error. Both AI
 * producer kinds below are rejected, but for DIFFERENT reasons, so each gets its own
 * remedy. Each claim was verified by parsing a node through `dagNodeSchema`, not read off
 * the field lists:
 *
 *   'schema-capable' — `prompt:` / `command:` / `loop:`: `output_format` survives the
 *                      transform, and on a valid structured turn the executor REPLACES
 *                      the node's output text with the validated JSON document. So
 *                      declaring one is both the fix (compare a field) and the opt-out
 *                      (the whole output is then a document the author controls, not
 *                      prose). A `loop:` runs its own sendQuery, so the schema reaches
 *                      the provider and each iteration's payload is validated against it.
 *   'loop-group'     — `loop_group:`: `output_format` survives the transform here too,
 *                      but the group never calls the provider itself — its completion
 *                      returns `output: lastIterationOutput` with no `structuredOutput`
 *                      and no `declaredOutputPaths`, so the whole-output channel is still the
 *                      last iteration's raw text. Declaring a schema cannot make
 *                      `$group.output` a JSON document. This is the one asymmetry left.
 *
 * Everything else keeps whole-output comparison: `bash:`/`script:` stdout is
 * author-controlled and exact by construction, an attention answer is what the answerer
 * typed, and a `workflow:` sub-run's output is the callee's business.
 *
 * `command:` is grouped with `prompt:` even though #2566 names only three node types: a
 * command file is an inline prompt that lives in another file, so excluding it would
 * leave the same hazard reachable by moving the prompt.
 */
function freeFormAiProducerKind(node: AuthoredDagNode): 'schema-capable' | 'loop-group' | null {
  if (isLoopGroupNode(node)) return 'loop-group';
  if (!isLoopNode(node) && !isAgentNode(node)) return null;
  return node.output_format === undefined ? 'schema-capable' : null;
}

/** The remedy clause for each rejected producer kind (see freeFormAiProducerKind). */
const GATE_ON_A_SHELL_NODE =
  "compute the decision in a 'bash:'/'script:' node (or an 'until_bash' check) and gate on that node's output instead";

/** `attentionOptionSchema` as JSON Schema: the shape a producer's options field must declare. */
const ATTENTION_OPTION_JSON_SCHEMA = z.toJSONSchema(attentionOptionSchema);

/**
 * Why a producer's `output_format` cannot yield attention options at `options`'s field,
 * or undefined when it can or declares no schema (the pause-time check then owns it).
 * The field must be an array whose items declare only `attentionOptionSchema`'s
 * properties, with the same types (any type for the untyped `value`), and require what it
 * requires.
 */
function referencedOptionsShapeError(
  options: string,
  producerOf: (id: string) => AuthoredNode | undefined
): string | undefined {
  const ref = parseWholeOutputRef(options);
  if (ref?.field === undefined) return undefined;
  const producer = producerOf(ref.nodeId);
  if (producer === undefined || isIncludeDirective(producer)) return undefined;
  let schema: unknown = producer.output_format;
  if (schema === undefined) return undefined;
  const path = ref.field.split('.');
  // Composed options are validated against the actual value when the wait runs.
  if (hasComposedOptions(schema, path)) return undefined;
  for (const key of path) {
    const properties: unknown = isRecord(schema) ? schema.properties : undefined;
    schema = isRecord(properties) ? properties[key] : undefined;
  }
  if (isAttentionOptionsSchema(schema)) return undefined;
  const { properties: optionProperties = {}, required: optionRequired = [] } =
    ATTENTION_OPTION_JSON_SCHEMA;
  const expected = Object.entries(optionProperties)
    .map(([key, property]) => {
      const type =
        isRecord(property) && property.type !== undefined ? String(property.type) : 'any';
      return optionRequired.includes(key) ? `${key}: ${type}` : `${key}?: ${type}`;
    })
    .join('; ');
  return `'${options}' must be an array of objects declaring only { ${expected} } in '${ref.nodeId}'s output_format`;
}

function isAttentionOptionsSchema(schema: unknown): boolean {
  const items: unknown = isRecord(schema) && schema.type === 'array' ? schema.items : undefined;
  const itemProperties: unknown = isRecord(items) ? items.properties : undefined;
  const itemRequired: unknown = isRecord(items) ? items.required : undefined;
  const { properties: optionProperties = {}, required: optionRequired = [] } =
    ATTENTION_OPTION_JSON_SCHEMA;
  return (
    isRecord(items) &&
    items.type === 'object' &&
    isRecord(itemProperties) &&
    Object.entries(itemProperties).every(([key, property]) => {
      const optionProperty = optionProperties[key];
      // An option property with no declared type (`value`) takes any producer type.
      return (
        isRecord(property) &&
        isRecord(optionProperty) &&
        (optionProperty.type === undefined || property.type === optionProperty.type)
      );
    }) &&
    optionRequired.every(
      key => key in itemProperties && Array.isArray(itemRequired) && itemRequired.includes(key)
    )
  );
}

function hasComposition(schema: unknown): boolean {
  return isRecord(schema) && COMPOSITION_KEYWORDS.some(key => Array.isArray(schema[key]));
}

function hasComposedOptions(schema: unknown, path: readonly string[]): boolean {
  if (!isRecord(schema)) return false;
  const [key, ...rest] = path;
  if (key === undefined) {
    if (hasComposition(schema)) return true;
    const items = Array.isArray(schema.items)
      ? [...schema.items, schema.additionalItems]
      : [schema.items];
    return items.some(hasComposedOptionItem);
  }
  if (compositionDeclaresPath(schema, path)) return true;
  return isRecord(schema.properties) && hasComposedOptions(schema.properties[key], rest);
}

function hasComposedOptionItem(schema: unknown): boolean {
  if (hasComposition(schema)) return true;
  const properties: unknown = isRecord(schema) ? schema.properties : undefined;
  return isRecord(properties) && Object.values(properties).some(hasComposition);
}

function compositionDeclaresPath(
  schema: Record<string, unknown>,
  path: readonly string[]
): boolean {
  for (const keyword of COMPOSITION_KEYWORDS) {
    const branches = schema[keyword];
    if (!Array.isArray(branches)) continue;
    for (const branch of branches) {
      if (!isRecord(branch)) continue;
      const declarations = declaredOutputPathsFromSchema(branch);
      if (
        declarations?.some(
          declared =>
            declared.length === path.length &&
            declared.every((segment, index) => segment === path[index])
        )
      )
        return true;
    }
  }
  return false;
}

/**
 * The load error for a `when:` that `parseWhenExpression` rejects: the unsupported
 * reference form when that is the cause, else a syntax error. The grouping hint is
 * added only when a parenthesis sits outside a quoted literal, so a typo like
 * `$a.output = 'x'` is not blamed on grouping.
 */
function unsupportedConditionSyntax(nodeId: string, field: string, text: string): string {
  const unsupported = unsupportedWhenReference(text);
  if (unsupported !== undefined) return `Node '${nodeId}' field '${field}': ${unsupported}`;
  const hasGrouping = ['(', ')'].some(paren => splitOutsideQuotes(text, paren).length > 1);
  const hint = hasGrouping ? 'Grouping parentheses are not supported; use' : 'Use';
  return `Node '${nodeId}' field '${field}' has unsupported condition syntax: "${text}". ${hint} comparisons joined by '&&'/'||' (AND binds tighter), or compute a decision in a script node`;
}

/** What every `validateDagStructure` check reads about the graph, built once per call. */
export interface DagScope {
  readonly nodes: readonly AuthoredNode[];
  readonly nodesById: ReadonlyMap<string, AuthoredNode>;
  readonly enclosingNodes: ReadonlyMap<string, AuthoredNode> | undefined;
  readonly includeAliases: ReadonlyMap<string, string> | undefined;
  readonly sessionInputs: ReadonlySet<string> | undefined;
  readonly loopBodyIds: ReadonlySet<string> | undefined;
  readonly commandContents: ReadonlyMap<string, IncludeCommandContent> | undefined;
  /** The loop_group whose body this scope is, and the scope that holds the group. */
  readonly within: LoopBodyPosition | undefined;
  /** See `ParseContext.admittedRun`. */
  readonly admittedRun: boolean;
  /** The nodes upstream of `nodeId`, those of the enclosing scopes included. */
  upstreamOf(nodeId: string): ReadonlySet<string>;
}

export interface LoopBodyPosition {
  readonly scope: DagScope;
  readonly groupId: string;
}

/** A node as its author wrote it: an inlined node by its own id and workflow. */
export function describeNode(node: AuthoredNode): string {
  if (isIncludeDirective(node)) return `include '${node.id}' of workflow '${node.include}'`;
  const composed = readComposedMeta(node);
  return composed === undefined
    ? `node '${node.id}'`
    : `node '${composed.nodeId}' inside included workflow '${composed.origin}'`;
}

/**
 * Why `readerId` may not read what `producerId` recorded, or null when it may. A read is
 * sound only when the producer is upstream: otherwise nothing makes the reader wait, and what
 * it finds, usually an empty text, depends on timing. An outer producer is upstream of a loop_group
 * body through the group, so the dependency that is missing there is the group's.
 *
 * An id no scope holds is not judged here; the checks for unknown nodes report it.
 */
function outputOrderProblem(readerId: string, producerId: string, scope: DagScope): string | null {
  if (scope.admittedRun || scope.upstreamOf(readerId).has(producerId)) return null;
  // The producer's scope, and the member of it that is the reader or holds the reader.
  let holder = scope;
  let memberId = readerId;
  while (!holder.nodesById.has(producerId)) {
    if (holder.within === undefined) return null;
    memberId = holder.within.groupId;
    holder = holder.within.scope;
  }
  if (memberId === producerId) {
    return memberId === readerId
      ? 'which is the node itself; a node cannot read its own output'
      : `which encloses it, so its output is recorded only after '${readerId}' has run`;
  }
  // An include's nodes carry the ids expansion gave them; its author wrote the include.
  const member = holder.nodesById.get(memberId);
  const reader = (member && readComposedMeta(member)?.includes[0]) ?? memberId;
  const producer = authoredProducerId(producerId, scope);
  if (holder.upstreamOf(producerId).has(memberId)) {
    return `which is not an upstream dependency: '${producer}' itself waits for '${reader}', so it always runs later`;
  }
  return `which is not an upstream dependency — add '${producer}' to '${reader}'.depends_on so its output is produced first`;
}

/** A producer id as its reader's author wrote it: an include's returned node by the include. */
export function authoredProducerId(producerId: string, scope: DagScope): string {
  return scope.includeAliases?.get(producerId) ?? producerId;
}

/** The load error for a `reference` that `field` of `reader` may not read, or null. */
export function referenceOrderError(
  reader: AuthoredNode,
  field: string,
  reference: string,
  producerId: string,
  scope: DagScope
): string | null {
  const problem = outputOrderProblem(reader.id, producerId, scope);
  if (problem === null) return null;
  return `${describeField(reader, field)} references '${reference}', ${problem}`;
}

/** The start of a load error about `field` of `node`, both as the author wrote them. */
function describeField(node: AuthoredNode, field: string): string {
  const subject = describeNode(node);
  // A block's author knows the inputs its nodes were composed with as `inputs`.
  const authoredField = field.replace(/^composed\./, '');
  return `${subject.charAt(0).toUpperCase()}${subject.slice(1)} field '${authoredField}'`;
}

/**
 * The load error for a text Archon fills that names a variable it no longer has, or null.
 * That includes a cancel reason and a wait's texts, where a person would read the bare name.
 */
function retiredVariableError(
  node: AuthoredNode,
  field: string,
  text: string,
  scope: DagScope
): string | null {
  if (scope.admittedRun) return null;
  const problem = retiredVariableProblem(text);
  return problem === undefined ? null : `${describeField(node, field)} ${problem}`;
}

/** The first `$node.output` in `text` whose producer is not upstream of `reader`. */
function textOrderError(
  reader: AuthoredNode,
  field: string,
  text: string,
  scope: DagScope,
  bodyNodes?: readonly AuthoredNode[]
): string | null {
  for (const [, producerId] of text.matchAll(new RegExp(OUTPUT_REF_SOURCE, 'g'))) {
    if (producerId === INPUTS_SCOPE || bodyNodes?.some(({ id }) => id === producerId)) continue;
    const reference = outputRefText(authoredProducerId(producerId, scope), undefined);
    const error = referenceOrderError(reader, field, reference, producerId, scope);
    if (error !== null) return error;
  }
  return null;
}

/**
 * The references an include's `with:` holds: their order, and no retired variable, reported
 * where its author wrote them.
 * Expansion copies them into the block, where the same rule would name the block's nodes.
 */
function checkIncludeArguments(node: AuthoredNode, scope: DagScope): string | null {
  if (!isIncludeDirective(node)) return null;
  for (const [name, value] of Object.entries(node.with ?? {})) {
    const error =
      typeof value === 'string'
        ? (retiredVariableError(node, `with.${name}`, value, scope) ??
          textOrderError(node, `with.${name}`, value, scope))
        : isBindingDirectiveShape(value)
          ? textOrderError(node, `with.${name}.from`, value.from, scope)
          : null;
    if (error !== null) return error;
  }
  return null;
}

/** A runtime-substituted text slot whose node-output references are checked. */
interface TemplateReferenceSource {
  readonly field: string;
  readonly text: string;
  readonly surface: TemplateSurface;
  readonly bodyNodes?: readonly AuthoredNode[];
}

/** A `$node.output.path` reference whose path is checked against the producer's declared outputs. */
interface OutputPathRef {
  readonly nodeId: string;
  readonly field?: string;
  readonly reference: string;
  readonly prior: boolean;
}

/**
 * Every runtime-substituted node-output reference of `node` points to a known node upstream
 * of it, no text names a retired variable, and no `when:` compares a free-form AI output to a
 * literal.
 */
export function checkNodeReferences(node: AuthoredNode, scope: DagScope): string | null {
  return (
    checkTemplateReferences(node, scope) ??
    checkIncludeArguments(node, scope) ??
    checkWaitOptions(node, scope) ??
    checkWhenCondition(node, scope)
  );
}

/**
 * template-walker.ts owns every engine template/reference field. Runtime substitution
 * is syntax-agnostic, so this scan checks each text slot verbatim. A command node's body
 * is one more prompt source (#5706): moving a prompt into a command file must not drop
 * its reference check.
 */
function templateReferenceSources(node: AuthoredNode, scope: DagScope): TemplateReferenceSource[] {
  const sources: TemplateReferenceSource[] = [];
  if (!isIncludeDirective(node)) {
    visitNodeTemplateSlots(
      node,
      slot => {
        // `when:` is checked from its parsed atoms by `checkWhenCondition`.
        if (!slot.outputReference || slot.surface === 'condition') return;
        sources.push({
          field: slot.path,
          text: slot.value,
          surface: slot.surface,
          ...(slot.path === 'loop_group.until_bash' && isLoopGroupNode(node)
            ? { bodyNodes: node.loop_group.nodes }
            : {}),
        });
      },
      { recursive: false }
    );
    const commandBody = commandBodySource(node, scope);
    if (commandBody !== undefined) sources.push(commandBody);
  }
  return sources;
}

/**
 * The body of the command file `node` reads when it runs, with the same include-alias
 * rename the runtime applies. Undefined when the node reads no command file, an include
 * already compiled its loop command into `loop.compiled_prompt`, or discovery found no
 * readable, non-empty body: an empty command is refused by discovery
 * (`emptyCommandProblems`), a missing or unreadable one by the validator and the run.
 */
function commandBodySource(
  node: AuthoredDagNode,
  scope: DagScope
): TemplateReferenceSource | undefined {
  let field: string;
  let name: string;
  if (isAgentNode(node) && node.source.kind === 'command') {
    field = 'command';
    name = node.source.name;
  } else if (
    isLoopNode(node) &&
    typeof node.loop.command === 'string' &&
    (node.loop as typeof node.loop & LoopWithCompiledCommand)[COMPILED_LOOP_COMMAND] === undefined
  ) {
    field = 'loop.command';
    name = node.loop.command;
  } else {
    return undefined;
  }
  const command = scope.commandContents?.get(name);
  if (command?.kind !== 'found') return undefined;
  return {
    field: `${field} ${command.path}`,
    text: resolveIncludeOutputAliases(node, command.content),
    surface: 'prompt',
  };
}

function checkTemplateReferences(node: AuthoredNode, scope: DagScope): string | null {
  for (const source of templateReferenceSources(node, scope)) {
    const error = checkTemplateReferenceSource(node, source, scope);
    if (error !== null) return error;
  }
  return null;
}

function checkTemplateReferenceSource(
  node: AuthoredNode,
  source: TemplateReferenceSource,
  scope: DagScope
): string | null {
  const nodeId = node.id;
  // In shell and script text the name can be the author's own variable.
  if (source.surface !== 'shell' && source.surface !== 'script') {
    const retired = retiredVariableError(node, source.field, source.text, scope);
    if (retired !== null) return retired;
  }
  const unsupported = unsupportedReferenceError(nodeId, source);
  if (unsupported !== null) return unsupported;
  const refs = textOutputPathRefs(source.text);
  return (
    unknownPriorNodeError(nodeId, source, refs, scope) ??
    declaredOutputPathError(nodeId, source, refs, scope) ??
    unknownTemplateNodeError(nodeId, source, scope) ??
    textOrderError(node, source.field, source.text, scope, source.bodyNodes)
  );
}

/**
 * The ids a `$LOOP_PREV.<id>` ref may name inside `body`: the body's own ids with its
 * nested descendants, plus every enclosing body's. Undefined while a body in that chain
 * still holds an `include:` directive, because the ids it expands to are not known
 * yet; the pass over the flattened graph checks those refs.
 */
export function priorRefIds(
  body: readonly AuthoredNode[],
  scope: DagScope
): ReadonlySet<string> | undefined {
  const enclosing = scope.enclosingNodes === undefined ? new Set<string>() : scope.loopBodyIds;
  if (enclosing === undefined || holdsInclude(body)) return undefined;
  return collectLoopBodyNodeIds(body, new Set(enclosing));
}

function holdsInclude(body: readonly AuthoredNode[]): boolean {
  return body.some(
    n => isIncludeDirective(n) || (isLoopGroupNode(n) && holdsInclude(n.loop_group.nodes))
  );
}

/**
 * Inside a loop_group body, a `$LOOP_PREV.<id>` ref must name a node of an enclosing body
 * (or, in `until_bash`, of the group's own body). The runtime reads any other id as empty,
 * so a `when:` gated on it is silently false every round. Expansion rebinds an include id
 * to the node its workflow returns; a ref it could not rebind reaches this check unchanged.
 *
 * A workflow's top level is not checked: a reusable block may read its own nodes'
 * previous round, which exists once it is included in a loop body. The pass over the
 * flattened graph checks those refs where they land.
 */
function unknownPriorNodeError(
  nodeId: string,
  source: TemplateReferenceSource,
  refs: readonly OutputPathRef[],
  scope: DagScope
): string | null {
  const allowed = source.bodyNodes ? priorRefIds(source.bodyNodes, scope) : scope.loopBodyIds;
  if (allowed === undefined) return null;
  for (const ref of refs) {
    if (!ref.prior || allowed.has(ref.nodeId)) continue;
    const alias = scope.includeAliases?.get(ref.nodeId);
    const named =
      alias === undefined
        ? `'${outputRefText(ref.nodeId, undefined, 'prior')}'`
        : `'${outputRefText(alias, undefined, 'prior')}' (include returns '${ref.nodeId}')`;
    const candidates = similarNodeIds(ref.nodeId, allowed);
    const hint = candidates.length > 0 ? `. Did you mean '${candidates[0]}'?` : '';
    return `Node '${nodeId}' field '${source.field}' references ${named}, which is not a node in an enclosing loop_group body${hint}`;
  }
  return null;
}

function unsupportedReferenceError(nodeId: string, source: TemplateReferenceSource): string | null {
  try {
    assertSupportedOutputRefs(source.text);
  } catch (error) {
    return `Node '${nodeId}' field '${source.field}': ${error instanceof Error ? error.message : String(error)}`;
  }
  return null;
}

/** The node-output references a parsed `when:` reads; `$INPUTS` atoms are inputs. */
function whenOutputPathRefs(expression: readonly (readonly WhenAtom[])[]): OutputPathRef[] {
  const refs: OutputPathRef[] = [];
  for (const { ref } of expression.flat()) {
    if (ref.kind === 'input') continue;
    const prior = ref.kind === 'loop_prev';
    refs.push({
      nodeId: ref.nodeId,
      field: ref.field,
      prior,
      reference: outputRefText(ref.nodeId, ref.field, prior ? 'prior' : 'current'),
    });
  }
  return refs;
}

function textOutputPathRefs(text: string): OutputPathRef[] {
  const refs: OutputPathRef[] = [];
  for (const [pattern, prior] of [
    [CURRENT_OUTPUT_PATH_SOURCE, false],
    [PRIOR_OUTPUT_PATH_SOURCE, true],
  ] as const) {
    for (const match of text.matchAll(new RegExp(pattern, 'g'))) {
      refs.push({ nodeId: match[1], field: match[2], reference: match[0], prior });
    }
  }
  return refs;
}

function outputPathProducer(
  ref: OutputPathRef,
  source: TemplateReferenceSource,
  scope: DagScope
): AuthoredNode | undefined {
  const { nodes, nodesById, enclosingNodes } = scope;
  return ref.prior
    ? (source.bodyNodes ?? (enclosingNodes ? nodes : undefined))?.find(
        candidate => candidate.id === ref.nodeId
      )
    : (nodesById.get(ref.nodeId) ??
        enclosingNodes?.get(ref.nodeId) ??
        source.bodyNodes?.find(candidate => candidate.id === ref.nodeId));
}

function declaredOutputPathError(
  nodeId: string,
  source: TemplateReferenceSource,
  refs: readonly OutputPathRef[],
  scope: DagScope
): string | null {
  for (const ref of refs) {
    const error = declaredOutputPathRefError(nodeId, source, ref, scope);
    if (error !== null) return error;
  }
  return null;
}

function declaredOutputPathRefError(
  nodeId: string,
  source: TemplateReferenceSource,
  ref: OutputPathRef,
  scope: DagScope
): string | null {
  if (ref.nodeId === INPUTS_SCOPE || ref.field === undefined) return null;
  const producer = outputPathProducer(ref, source, scope);
  if (!producer || isIncludeDirective(producer)) return null;
  const paths = definedOutputPaths(producer);
  if (paths === undefined) return null;
  const alias = scope.includeAliases?.get(ref.nodeId);
  try {
    if (alias === undefined) {
      assertDeclaredOutputPath(paths, ref.nodeId, ref.field, ref.reference);
    } else {
      const reference = outputRefText(alias, ref.field, ref.prior ? 'prior' : 'current');
      assertDeclaredOutputPath(paths, alias, ref.field, reference);
    }
  } catch (error) {
    return `Node '${nodeId}' field '${source.field}': ${error instanceof Error ? error.message : String(error)}`;
  }
  return null;
}

function unknownTemplateNodeError(
  nodeId: string,
  source: TemplateReferenceSource,
  scope: DagScope
): string | null {
  const { nodesById, enclosingNodes } = scope;
  const outputRefPattern = new RegExp(OUTPUT_REF_SOURCE, 'g');
  let m: RegExpExecArray | null;
  while ((m = outputRefPattern.exec(source.text)) !== null) {
    const refNodeId = m[1];
    // `$INPUTS.name` is an input macro. In particular, `$INPUTS.output` also
    // matches the canonical node-ref grammar, so the macro must take precedence.
    if (refNodeId === INPUTS_SCOPE) continue;
    if (refNodeId === 'LOOP_PREV' && enclosingNodes !== undefined) continue;
    // Output refs (unlike depends_on) may also reach ENCLOSING-scope nodes: the
    // executor seeds a loop_group iteration's scoped output map with the outer
    // DAG's outputs, so `$outerNode.output` inside a body prompt is valid.
    if (
      refNodeId !== undefined &&
      !nodesById.has(refNodeId) &&
      !enclosingNodes?.has(refNodeId) &&
      !source.bodyNodes?.some(bodyNode => bodyNode.id === refNodeId)
    ) {
      if (source.bodyNodes !== undefined) {
        return `Node '${nodeId}' field '${source.field}' references unknown node '$${refNodeId}.output'. Expected a node in the loop_group body or current/enclosing DAG scope`;
      }
      return `Node '${nodeId}' field '${source.field}' references unknown node '$${refNodeId}.output'. In a composed workflow, pass caller data through declared 'inputs:' and caller 'with:' instead of referencing a caller node directly`;
    }
  }
  return null;
}

function checkWaitOptions(node: AuthoredNode, scope: DagScope): string | null {
  if (isIncludeDirective(node) || !isWaitNode(node)) return null;
  if (typeof node.wait.options !== 'string') return null;
  const error = referencedOptionsShapeError(
    node.wait.options,
    id => scope.nodesById.get(id) ?? scope.enclosingNodes?.get(id)
  );
  return error === undefined ? null : `Node '${node.id}' field 'wait.options': ${error}`;
}

function checkWhenCondition(node: AuthoredNode, scope: DagScope): string | null {
  if (node.when === undefined) return null;
  const expression = parseWhenExpression(node.when, scope.enclosingNodes !== undefined);
  if (expression === null) {
    return unsupportedConditionSyntax(node.id, 'when', node.when);
  }
  // A real node's references are checked against producers' declared outputs here; an
  // include directive's are checked once it is flattened into real nodes.
  if (!isIncludeDirective(node)) {
    const source: TemplateReferenceSource = {
      field: 'when',
      text: node.when,
      surface: 'condition',
    };
    const refs = whenOutputPathRefs(expression);
    const error =
      unknownPriorNodeError(node.id, source, refs, scope) ??
      declaredOutputPathError(node.id, source, refs, scope);
    if (error !== null) return error;
  }
  return (
    unknownWhenNodeError(node.id, node.when, expression, scope) ??
    whenOrderError(node, node.when, expression, scope) ??
    wholeOutputComparisonError(node.id, expression, scope)
  );
}

/**
 * A current-iteration node an atom names must exist in this or an enclosing scope.
 * `$INPUTS` atoms are inputs, and `$LOOP_PREV` atoms are checked by `unknownPriorNodeError`.
 */
function unknownWhenNodeError(
  nodeId: string,
  when: string,
  expression: readonly (readonly WhenAtom[])[],
  scope: DagScope
): string | null {
  for (const { ref, refSpan } of expression.flat()) {
    if (ref.kind !== 'node') continue;
    if (scope.nodesById.has(ref.nodeId) || scope.enclosingNodes?.has(ref.nodeId)) continue;
    return `Node '${nodeId}' field 'when' references unknown node '${when.slice(...refSpan)}'. In a composed workflow, pass caller data through declared 'inputs:' and caller 'with:' instead of referencing a caller node directly`;
  }
  return null;
}

function whenOrderError(
  node: AuthoredNode,
  when: string,
  expression: readonly (readonly WhenAtom[])[],
  scope: DagScope
): string | null {
  for (const { ref, refSpan } of expression.flat()) {
    if (ref.kind !== 'node') continue;
    const reference = when
      .slice(...refSpan)
      .replace(ref.nodeId, authoredProducerId(ref.nodeId, scope));
    const error = referenceOrderError(node, 'when', reference, ref.nodeId, scope);
    if (error !== null) return error;
  }
  return null;
}

/**
 * #2566: reject a `when:` that compares a producer's WHOLE free-form AI output to
 * a literal. `actual === expected` on a model's entire reply is false as soon as
 * the model writes "This is a BUG." instead of "BUG" — and the node is then
 * skipped with no error, so the run reaches a terminal state looking successful
 * while having quietly done less than the author asked for. Caught here, before
 * any spend, with the fix in the message.
 *
 * The atom decomposition comes from the shared `when-atom` parser, the same one
 * the evaluator runs.
 */
function wholeOutputComparisonError(
  nodeId: string,
  expression: readonly (readonly WhenAtom[])[],
  scope: DagScope
): string | null {
  for (const atom of expression.flat()) {
    if (atom.ref.kind !== 'node' || atom.ref.field !== undefined) continue;
    const producerId = atom.ref.nodeId;
    const producer = scope.nodesById.get(producerId) ?? scope.enclosingNodes?.get(producerId);
    if (!producer || isIncludeDirective(producer)) continue;
    const kind = freeFormAiProducerKind(producer);
    if (kind === null) continue;
    const problem = `Node '${nodeId}' field 'when' compares the whole output of AI node '${producerId}' to a literal ('${atom.expected}'). That output is free-form prose, so the comparison silently fails and '${nodeId}' is skipped.`;
    if (kind === 'schema-capable') {
      return `${problem} Declare 'output_format' on '${producerId}' and compare a field (e.g. "$${producerId}.output.status ${atom.operator} '${atom.expected}'"), or produce the value from a 'bash:'/'script:' node`;
    }
    if (kind === 'loop-group') {
      return `${problem} A 'loop_group:' node's output is the last iteration's raw text — unlike a 'prompt:' node, declaring 'output_format' does not replace it with the JSON document — so ${GATE_ON_A_SHELL_NODE}`;
    }
    // Exhaustive: a new producer kind must state its own reason rather than inherit
    // whichever branch happened to be last. Silently handing an author the wrong
    // remedy is the same class of failure this whole check exists to remove.
    return kind satisfies never;
  }
  return null;
}
