import { z } from 'zod';
import type { InvocationListings } from '../invocation-listings';
import {
  type WorkflowRun,
  type NodeOutput,
  type DagNode,
  type BindingDirective,
  readSubrunMetadata,
  inputEnvKey,
  isExecNode,
  isBindingDirective,
  isBindingDirectiveShape,
  isTypedOutputsDirective,
} from '../schemas';
import {
  type JsonValue,
  type TemplateToken,
  canonicalValueText,
  assertProducerNotFailed,
  resolveNodeOutputField,
  parseWholeInputsRef,
  similarNodeIds,
  parseWholeOutputRef,
  OutputRefError,
  parseWholeExecutionCheckoutRef,
  resolveExecutionCheckoutStart,
  templateToken,
  CURRENT_OUTPUT_PATH_SOURCE,
  assertSupportedOutputRefs,
  substituteTemplate,
  inputRefToken,
  type InputScope,
  isAbsentInputForward,
  resolveInputValue,
} from '../output-ref';
import { shellInputRefToken } from '../exec-input-references';
import { readComposedMeta } from '../compiled-command';
import {
  substituteWorkflowVariables,
  waitQuestionTokens,
  type TemplateReferences,
  type WaitQuestionValues,
} from '../workflow-variables';
import {
  type AttentionOption,
  type AttentionRecommendation,
  OTHER_ATTENTION_OPTION,
  attentionDeclarationProblem,
  attentionOptionsSchema,
  attentionRecommendationSchema,
  type WaitCondition,
} from '../schemas/wait-node';
import { artifactPointerSchema, type ArtifactPointer } from '../schemas/artifact-pointer';
import { getLog } from './log';
import type { RunLayersContext } from './run-context';
import { type LoopBodyScope, loopScopeTokens, substituteLoopBodyText } from './loop-scope';
import { shellQuoteOrFile } from './shell-quote';

/**
 * Resolve this run's named inputs (#2470) from its row's `metadata.inputs`. A fresh run
 * writes its complete `$INPUTS` there when it starts (pack settings, declared defaults,
 * supplied values); a `workflow:` child's parent first stamps its `with:` map there at
 * spawn. Nodes read it as `RunDerived.inputs`, never from the row.
 * Values are logical JSON values (#2637): `readSubrunMetadata` prefers the
 * `inputs_values` sibling key and degrades to the legacy text map.
 */
export function resolveRunInputs(
  workflowRun: Pick<WorkflowRun, 'metadata'>
): Record<string, JsonValue> | undefined {
  return readSubrunMetadata(workflowRun.metadata as Record<string, unknown> | undefined).inputs;
}

/**
 * Everything resolving a composed input value needs; the caller has all of it in scope.
 * `workflowRun` is a Pick so the dry-run simulator — which has no WorkflowRun row —
 * can construct one for {@link resolveNodeBindings} (#2637); executor callers pass
 * their full run unchanged.
 */
export interface ShellInputContext {
  workflowRun: Pick<WorkflowRun, 'id' | 'user_message'>;
  /** The run's `$INPUTS`. */
  inputs: InputScope;
  artifactsDir: string;
  stateDir: string;
  baseBranch: string;
  docsDir: string;
  nodeOutputs: Map<string, NodeOutput>;
  loopBodyScopes: readonly LoopBodyScope[];
}

/**
 * Env-var bag delivering named inputs to a node shell as `INPUTS_<UPPER_SNAKE>`.
 *
 * Sources, in precedence order:
 *   - the RUN's own inputs (#2470) — a `workflow:` sub-run child carries them in metadata.
 *   - the node's COMPOSED inputs (#1764) — the contract-resolved `inputs:` of the workflow
 *     this node was authored in, stamped at expansion when it arrived through `include:`.
 *     These win: a node's own file is the nearer contract. This bag is their only channel
 *     into a shell or script: `$INPUTS.<name>` in a bash body is rendered as a read of it
 *     (exec-input-references.ts), and a script body that names one is refused (#2115).
 *   - node-local `with:` bindings on script nodes (#2637), the nearest contract.
 *
 * A composed value resolves like a `workflow:` node's `with:` value, through
 * {@link resolveWorkflowValue} (its text is NOT shell-safe: these become env values, never
 * shell source), and here rather than at load because a value may hold
 * `$ARTIFACTS_DIR` or a ref that only exists at run time. Values are never shell-escaped:
 * the env bag is itself the injection-safe channel (#2115), which is why they never touch
 * the script source.
 *
 * The dry-run simulator builds the bag with this function too, so the preview cannot drift
 * from the real run.
 */
export function inputEnvVars(node: DagNode, ctx: ShellInputContext): NodeInputEnvironment {
  const env: NodeJS.ProcessEnv = {};
  const names = new Map<string, string>();
  const set = (name: string, text: string): void => {
    env[inputEnvKey(name)] = text;
    names.set(inputEnvKey(name), name);
  };
  for (const [name, value] of Object.entries(ctx.inputs.values)) {
    // Canonical text (#2637): env vars are text, so a typed input rides its one
    // deterministic representation (strings raw, everything else JSON text).
    set(name, canonicalValueText(value));
  }
  const ownWith =
    isExecNode(node) && node.runtime !== 'sh' && node.with !== undefined ? node.with : undefined;
  const composed = readComposedMeta(node);
  for (const [name, value] of Object.entries(composed?.inputs ?? {})) {
    // Overridden by the node's own binding below, so never resolved (it could fail the node).
    if (
      !Object.hasOwn(ownWith ?? {}, name) &&
      !isAbsentInputForward(name, value, ctx.inputs, composed?.forwarded ?? [])
    )
      set(name, canonicalValueText(resolveWorkflowValue(node.id, name, value, ctx, false)));
  }
  // Node-local bindings (#2637): a script node's own `with:` map, the NEAREST source, so it
  // wins over composed and run inputs. Resolution failures throw and fail the node.
  if (ownWith !== undefined) {
    for (const [name, value] of Object.entries(resolveNodeBindings(node.id, ownWith, ctx))) {
      set(name, canonicalValueText(value));
    }
  }
  return { env, names };
}

/** A node's `INPUTS_*` bag, and the declared name behind each key for diagnostics. */
export interface NodeInputEnvironment {
  readonly env: NodeJS.ProcessEnv;
  readonly names: ReadonlyMap<string, string>;
}

/**
 * The logical value of one whole `$node.output[.field]` reference (#2637): the
 * producer's parsed structured payload when it has one (else its output text) for
 * the unfielded form, and the raw field value under the strict no-silent-drop
 * contract for the fielded form (declared-optional-absent → '').
 *
 * The unfielded form does not look at the producer's state: `resolveBindingDirective`, its
 * only caller for that form, has already refused a producer that did not run or failed. The
 * fielded form is refused inside `resolveNodeOutputField` (#2713).
 */
function wholeRefLogicalValue(
  producer: NodeOutput,
  nodeId: string,
  field: string | undefined,
  reference: string
): JsonValue {
  if (field === undefined) {
    const structured = 'structuredOutput' in producer ? producer.structuredOutput : undefined;
    // Provider payloads are ajv-validated / DB-round-tripped JSON, so the cast
    // asserts what production already guarantees.
    return structured !== undefined ? (structured as JsonValue) : producer.output;
  }
  const resolution = resolveNodeOutputField(producer, nodeId, field, reference);
  return resolution.kind === 'empty' ? '' : (resolution.value as JsonValue);
}

/**
 * Resolve one `with:` value to its logical JSON value (#2637). `consumerId` and `name` are
 * the node and binding a refusal names.
 *
 * In order:
 *  - a binding directive `{ from, if_skipped? }` resolves as {@link resolveBindingDirective};
 *  - any other non-string literal (boolean/number/null/array/object) passes through as-is;
 *  - a string that is EXACTLY one whole `$INPUTS.<name>` reference resolves to the
 *    LOGICAL value (type preserved);
 *  - a string that is EXACTLY one whole `$node.output[.field]` reference means
 *    `{ from: <reference> }`, so a producer that did not run, or failed, throws (#8609);
 *  - any other string is a template: text substitution (workflow vars and
 *    `$node.output` refs), exactly as `input:` resolves.
 *
 * `strictWholeRef` only decides what an unfielded reference to a node with NO recorded
 * output does: node-local bindings FAIL (with a did-you-mean hint); `workflow:`/fan-out
 * `with:` values and composed inputs keep the template path's lenient ''. Fielded refs
 * fail everywhere.
 */
export function resolveWorkflowValue(
  consumerId: string,
  name: string,
  rawValue: JsonValue,
  ctx: ShellInputContext,
  strictWholeRef: boolean
): JsonValue {
  if (isBindingDirectiveShape(rawValue))
    return resolveBindingDirective(consumerId, name, rawValue, ctx);
  if (typeof rawValue !== 'string') return rawValue;
  const inputsName = parseWholeInputsRef(rawValue);
  if (inputsName !== undefined) return resolveInputValue(inputsName, ctx.inputs);
  const wholeRef = parseWholeOutputRef(rawValue);
  if (wholeRef !== undefined) {
    if (ctx.nodeOutputs.has(wholeRef.nodeId)) {
      return resolveBindingDirective(consumerId, name, { from: rawValue.trim() }, ctx);
    }
    if (wholeRef.field !== undefined) {
      throw new OutputRefError(wholeRef.nodeId, wholeRef.field, 'unknown-node', {
        reference: rawValue.trim(),
        candidates: similarNodeIds(wholeRef.nodeId, ctx.nodeOutputs.keys()),
      });
    }
    if (strictWholeRef) {
      const candidates = similarNodeIds(wholeRef.nodeId, ctx.nodeOutputs.keys());
      const hint =
        candidates.length > 0 ? ` Did you mean: ${candidates.map(c => `'${c}'`).join(', ')}?` : '';
      throw new Error(
        `Binding value '$${wholeRef.nodeId}.output' references node '${wholeRef.nodeId}', ` +
          'but no node with that id has produced output at this point — the id is either ' +
          'unknown (a typo) or belongs to a node that has not run before this reference.' +
          `${hint} Fix the id, or add '${wholeRef.nodeId}' to depends_on.`
      );
    }
    // Lenient surface: fall through to the template path, which resolves the unknown
    // whole-text ref to '' with a warn.
  }
  return resolveValueTemplate(rawValue, ctx);
}

/**
 * Resolve a value template to text: a `with:` value that is not one whole reference,
 * `fan_out.items`, or a `workflow:` node's `input:`. It replaces workflow variables — never
 * shell-safe, a value is delivered as data, not shell source — and `$node.output`
 * references, in one pass.
 */
export function resolveValueTemplate(template: string, ctx: ShellInputContext): string {
  return substituteWorkflowVariables(
    template,
    ctx.workflowRun.id,
    ctx.workflowRun.user_message,
    ctx.artifactsDir,
    ctx.baseBranch,
    ctx.docsDir,
    undefined,
    {
      stateDir: ctx.stateDir,
      inputs: ctx.inputs,
      references: nodeTemplateReferences(template, ctx),
    }
  );
}

/**
 * Resolve a command/script node's node-local `with:` map (#2637) to logical values.
 *
 * A plain-object value is the explicit binding directive `{ from, if_skipped? }`:
 * `from` reads one whole upstream ref; a producer that did not run (skipped or
 * pending — reachable under `trigger_rule: all_done` across a skipped branch)
 * takes `if_skipped` instead, and without one the node fails with the fix named. A plain
 * whole reference is the same read with no `if_skipped`.
 * A typed-outputs directive `{ outputs }` never reaches here unresolved: `bindTypedOutputs`
 * has already replaced it with its array, which passes through as a literal.
 * Everything else resolves through {@link resolveWorkflowValue} in strict mode.
 * The loader guarantees bound producers are upstream `depends_on`, so resolution
 * here is a per-node pre-step with no new scheduling.
 *
 * Exported for the dry-run simulator, which must resolve bindings with THIS function so
 * preview and execution cannot drift (#2637 R2).
 */
export function resolveNodeBindings(
  consumerId: string,
  withMap: Record<string, JsonValue | BindingDirective>,
  ctx: ShellInputContext
): Record<string, JsonValue> {
  const resolved: Record<string, JsonValue> = {};
  for (const [name, rawValue] of Object.entries(withMap)) {
    if (isBindingDirective(rawValue)) {
      resolved[name] = resolveBindingDirective(consumerId, name, rawValue, ctx);
      continue;
    }
    if (isTypedOutputsDirective(rawValue)) {
      // Reading the run's records is asynchronous, so `bindTypedOutputs` replaces the
      // directive before a script node's bindings reach this resolver. Any other path
      // here has no array to give, and must not deliver the directive as a literal.
      throw new Error(
        `Node '${consumerId}' binding '${name}': '{ outputs: ${String(rawValue.outputs)} }' is only resolved for a script node's own 'with:' map`
      );
    }
    if (typeof rawValue === 'object' && rawValue !== null && !Array.isArray(rawValue)) {
      // The loader rejects this shape at load time; programmatic definitions can
      // still reach here, so keep the failure loud and actionable.
      throw new Error(
        `Node '${consumerId}' binding '${name}': an object value must be a binding directive ` +
          "{ from: '$node.output[.field]', if_skipped?: <value> }. Use a string, number, " +
          'boolean, null, or array for a literal value.'
      );
    }
    const checkoutProducer =
      typeof rawValue === 'string' ? parseWholeExecutionCheckoutRef(rawValue) : undefined;
    resolved[name] =
      checkoutProducer !== undefined
        ? resolveExecutionCheckoutStart(ctx.nodeOutputs.get(checkoutProducer), checkoutProducer)
        : resolveWorkflowValue(consumerId, name, rawValue, ctx, true);
  }
  return resolved;
}

export function resolveBindingDirective(
  consumerId: string,
  name: string,
  directive: BindingDirective,
  ctx: ShellInputContext
): JsonValue {
  const ref = parseWholeOutputRef(directive.from);
  if (ref === undefined) {
    throw new Error(
      `Node '${consumerId}' binding '${name}': 'from' must be exactly one whole ` +
        `'$node.output' or '$node.output.field' reference, got '${directive.from}'.`
    );
  }
  const producer = ctx.nodeOutputs.get(ref.nodeId);
  if (producer === undefined || producer.state === 'skipped' || producer.state === 'pending') {
    // Presence-keyed: `if_skipped: null` (or false/0/'') is a real declared default.
    if (Object.hasOwn(directive, 'if_skipped')) {
      const fallback = directive.if_skipped as JsonValue;
      return typeof fallback === 'string'
        ? substituteLoopBodyText(fallback, ctx.loopBodyScopes)
        : fallback;
    }
    throw new Error(
      `Node '${consumerId}' binding '${name}' reads '${directive.from}', but node ` +
        `'${ref.nodeId}' did not run (skipped or pending), so it has no output to read. ` +
        'To supply a value for that case, write the binding as ' +
        `{ from: '${directive.from}', if_skipped: <value> }, or guard '${consumerId}' ` +
        "with a 'when:' condition."
    );
  }
  // A failed producer never falls back to `if_skipped` (#2696): that default exists for
  // a branch that legitimately didn't run, not for a run that ran and produced a result
  // that can't be trusted (a loop_group's failure paths carry the last completed
  // iteration's real output text — non-empty, often valid JSON — which would otherwise
  // resolve here as if the group had succeeded). Routes through `assertProducerNotFailed`
  // in output-ref.ts (#2722, extending #2710's original guard to every whole-text reader
  // of nodeOutputs through one shared function).
  assertProducerNotFailed(
    producer,
    failed =>
      `Node '${consumerId}' binding '${name}' reads '${directive.from}', but node ` +
      `'${ref.nodeId}' failed (${failed.error}), so its output cannot be trusted. ` +
      "A binding never falls back to 'if_skipped' for a failed producer — fix the " +
      `failure, or guard '${consumerId}' with a 'when:' condition that excludes the ` +
      'failed branch.'
  );
  return wholeRefLogicalValue(producer, ref.nodeId, ref.field, directive.from.trim());
}

export interface RequiredOutputRefContext {
  consumerId: string;
  field: 'loop.until_bash' | 'loop_group.until_bash';
}

export function requiredOutputRefError(
  context: RequiredOutputRefContext,
  ref: string,
  detail: string
): Error {
  return new Error(
    `Node '${context.consumerId}' field '${context.field}' cannot resolve '${ref}': ${detail}`
  );
}

/**
 * The `$node_id.output[.field]` reference, resolved against `nodeOutputs`.
 *
 * @param escapedForBash - When true, wraps substituted values in single quotes so
 *   they are safe to embed in bash scripts passed to `bash -c`. Set true only for
 *   bash node script substitution; AI/command prompt substitution should use false.
 * @param requiredContext - Makes unavailable whole-output refs fail with the owning
 *   decision surface named. Used by `until_bash`; other callers keep the legacy empty
 *   fallback. Field refs remain strict in either mode.
 */
export function nodeOutputRefToken(
  nodeOutputs: Map<string, NodeOutput>,
  escapedForBash: boolean,
  artifactsDir?: string,
  requiredContext?: RequiredOutputRefContext
): TemplateToken {
  return templateToken(CURRENT_OUTPUT_PATH_SOURCE, groups => {
    const [match, nodeId] = groups;
    // An optional group that did not match is undefined, whatever RegExpExecArray says.
    const field: string | undefined = groups[2];
    const nodeOutput = nodeOutputs.get(nodeId);
    if (!nodeOutput) {
      return missingNodeOutputRef(
        nodeOutputs,
        nodeId,
        field,
        match,
        escapedForBash,
        requiredContext
      );
    }
    if (!field) {
      return wholeNodeOutputRef(
        nodeOutput,
        nodeId,
        match,
        escapedForBash,
        artifactsDir,
        requiredContext
      );
    }
    return nodeOutputFieldRef(
      nodeOutput,
      nodeId,
      field,
      match,
      escapedForBash,
      artifactsDir,
      requiredContext
    );
  });
}

function missingNodeOutputRef(
  nodeOutputs: Map<string, NodeOutput>,
  nodeId: string,
  field: string | undefined,
  match: string,
  escapedForBash: boolean,
  requiredContext?: RequiredOutputRefContext
): string {
  // The loader refuses a reference to a node that is not upstream, so this is reached
  // only by a definition built in code that skipped the loader, or by a run admitted
  // before the loader refused it. A `.field` ref fails the consuming node loudly,
  // matching the strict no-silent-drop posture for known-producer field access below.
  // The whole-text `$id.output` form stays lenient ('') so an admitted run goes on.
  // `until_bash` opts into requiredContext because empty text would become an
  // input to a completion decision rather than merely missing display text.
  if (field) {
    const error = new OutputRefError(nodeId, field, 'unknown-node', {
      reference: match,
      candidates: similarNodeIds(nodeId, nodeOutputs.keys()),
    });
    throw requiredContext ? requiredOutputRefError(requiredContext, match, error.message) : error;
  }
  if (requiredContext) {
    const candidates = similarNodeIds(nodeId, nodeOutputs.keys());
    const hint =
      candidates.length > 0
        ? ` Did you mean: ${candidates.map(candidate => `'${candidate}'`).join(', ')}?`
        : '';
    throw requiredOutputRefError(
      requiredContext,
      match,
      `node '${nodeId}' has not produced output at this point.${hint} Fix the id, or ensure '${nodeId}' runs before this check.`
    );
  }
  getLog().warn({ nodeId, match }, 'dag_node_output_ref_unknown_node');
  return escapedForBash ? "''" : '';
}

function wholeNodeOutputRef(
  nodeOutput: NodeOutput,
  nodeId: string,
  match: string,
  escapedForBash: boolean,
  artifactsDir?: string,
  requiredContext?: RequiredOutputRefContext
): string {
  if (requiredContext && (nodeOutput.state === 'skipped' || nodeOutput.state === 'pending')) {
    throw requiredOutputRefError(
      requiredContext,
      match,
      `node '${nodeId}' did not run (skipped or pending), so it has no output to read. Fix the dependency or guard the consuming loop.`
    );
  }
  if (requiredContext && nodeOutput.state === 'failed') {
    throw requiredOutputRefError(
      requiredContext,
      match,
      `node '${nodeId}' failed (${nodeOutput.error}), so its output cannot be trusted. Fix the failure or guard the consuming loop.`
    );
  }
  // A failed producer's stale output is never spliced into a consumer's own
  // prompt/bash/command body (#2713) — matches resolveBindingDirective's #2710
  // guard for the same class of bug (a loop_group's failure paths leave real,
  // last-completed-iteration text behind). Routes through `assertProducerNotFailed`
  // in output-ref.ts (#2722), which every whole-text reader of nodeOutputs shares.
  assertProducerNotFailed(
    nodeOutput,
    failed =>
      `'$${nodeId}.output' references node '${nodeId}', but it failed ` +
      `(${failed.error}), so its output cannot be spliced into this node's ` +
      "prompt/script — a failed producer's stale output is never trusted. Fix the " +
      "failure, or guard this node with a 'when:' condition that excludes the " +
      'failed branch.'
  );
  return escapedForBash
    ? shellQuoteOrFile(nodeOutput.output, nodeId, undefined, artifactsDir)
    : nodeOutput.output;
}

function nodeOutputFieldRef(
  nodeOutput: NodeOutput,
  nodeId: string,
  field: string,
  match: string,
  escapedForBash: boolean,
  artifactsDir?: string,
  requiredContext?: RequiredOutputRefContext
): string {
  // No-silent-drop field access (resolveNodeOutputField): prefers the parsed
  // structuredOutput payload, falls back to parsing `output`, and THROWS an
  // OutputRefError for an unresolvable reference (field not in the producer's
  // declared schema, or a schemaless node whose output isn't JSON / lacks the
  // key). The throw propagates to runLayers' per-node catch → the
  // consuming node fails visibly instead of receiving a poisoned ''. The only
  // value that resolves to empty is an author-declared-optional field.
  let resolution: ReturnType<typeof resolveNodeOutputField>;
  try {
    resolution = resolveNodeOutputField(nodeOutput, nodeId, field, match);
  } catch (error) {
    if (requiredContext && error instanceof OutputRefError) {
      throw requiredOutputRefError(requiredContext, match, error.message);
    }
    throw error;
  }
  if (resolution.kind === 'empty') return escapedForBash ? "''" : '';
  const value = resolution.value;
  // numbers and booleans are shell-safe without quoting: JSON disallows
  // NaN/Infinity so String(number) is digits/sign/'.', and String(boolean) is
  // 'true'/'false' — no shell metacharacters.
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  // Everything else takes the one value→text rule (strings raw; arrays/objects/
  // null as canonical JSON so downstream tools like jq get one JSON literal),
  // with the bash-escaping decision staying here at the call site.
  const text = canonicalValueText(value);
  return escapedForBash ? shellQuoteOrFile(text, nodeId, field, artifactsDir) : text;
}

/** What a node's template resolves against besides its workflow variables. */
export interface TemplateSources {
  nodeOutputs: Map<string, NodeOutput>;
  /** One per enclosing loop_group iteration, outermost first; empty outside a body. */
  loopBodyScopes: readonly LoopBodyScope[];
}

/**
 * How a template's resolved values are embedded: `prompt` raw; `shell` shell-quoted, for
 * bash bodies and `until_bash`; `script` raw, with user-controlled free text left to env
 * delivery (#2115).
 */
export type TextSurface = 'prompt' | 'shell' | 'script';

/**
 * The reference grammars a node's own template resolves in the same pass as its workflow
 * variables (#4046): every enclosing loop_group scope, outermost first, then `$node.output`.
 * A shell template's `$INPUTS.<name>` comes first, as a read of the environment. Unsupported
 * output paths are rejected on the template itself, never on a value substituted into it.
 */
export function nodeTemplateReferences(
  template: string,
  sources: TemplateSources,
  surface: TextSurface = 'prompt',
  options: { artifactsDir?: string; requiredContext?: RequiredOutputRefContext } = {}
): TemplateReferences {
  assertSupportedOutputRefs(template);
  return {
    before: [
      ...(surface === 'shell' ? [shellInputRefToken(template)] : []),
      ...sources.loopBodyScopes.flatMap(scope => loopScopeTokens(scope, surface)),
    ],
    after: [
      nodeOutputRefToken(
        sources.nodeOutputs,
        surface === 'shell',
        options.artifactsDir,
        options.requiredContext
      ),
    ],
  };
}

/**
 * Substitute $node_id.output and $node_id.output.field references, and the enclosing
 * loop_group scopes' references, in text that carries no workflow variables (a gate
 * message, a cancel reason, a wait timestamp). See {@link nodeOutputRefToken}.
 */
export function substituteNodeOutputRefs(
  prompt: string,
  nodeOutputs: Map<string, NodeOutput>,
  loopBodyScopes: readonly LoopBodyScope[],
  escapedForBash = false,
  artifactsDir?: string,
  requiredContext?: RequiredOutputRefContext
): string {
  const { before, after } = nodeTemplateReferences(
    prompt,
    { nodeOutputs, loopBodyScopes },
    escapedForBash ? 'shell' : 'prompt',
    { artifactsDir, requiredContext }
  );
  return substituteTemplate(prompt, [...before, ...after]);
}

/**
 * Substitute a wait's text: node outputs, enclosing loop scopes and `$INPUTS`. An attention
 * wait's question also passes the run's `values`, which fill `WAIT_QUESTION_VARIABLES`; every
 * other workflow variable stays literal, and `archon validate workflows` reports it. An event
 * name passes none, so the signal that wakes it does not change. The dry run renders the
 * question through this function so its preview cannot drift from what the operator receives.
 */
export function substituteWaitMessage(
  text: string,
  sources: TemplateSources,
  inputs: InputScope,
  values?: WaitQuestionValues
): string {
  const { before, after } = nodeTemplateReferences(text, sources);
  return substituteTemplate(text, [
    ...before,
    ...(values === undefined ? [] : waitQuestionTokens(values)),
    inputRefToken(inputs),
    ...after,
  ]);
}

/**
 * Read one whole `$node.output.<field>` reference of an attention wait when it pauses and
 * hold it to `schema`, the same schema its literal form passes. The node fails, naming the
 * producer, rather than pausing with a question nobody can answer.
 */
function resolveAttentionField<T>(
  nodeId: string,
  field: string,
  reference: string,
  schema: z.ZodType<T>,
  /** What the value fails to be, with its verb: "are not a valid option list …". */
  shape: string,
  nodeOutputs: ReadonlyMap<string, NodeOutput>
): T {
  const ref = parseWholeOutputRef(reference);
  const producer = ref === undefined ? undefined : nodeOutputs.get(ref.nodeId);
  if (ref === undefined || producer === undefined) {
    throw new Error(
      `Wait node '${nodeId}' ${field} '${reference}' reads no node that has produced output`
    );
  }
  const parsed = schema.safeParse(
    wholeRefLogicalValue(producer, ref.nodeId, ref.field, reference.trim())
  );
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map(issue => (issue.path.length > 0 ? `${issue.path.join('.')}: ` : '') + issue.message)
      .join('; ');
    throw new Error(
      `Wait node '${nodeId}' ${field} '${reference}' from '${ref.nodeId}' ${shape}: ${problems}`
    );
  }
  return parsed.data;
}

/**
 * Resolve an attention wait's options when it pauses. A whole `$node.output.<field>`
 * reference is read here and must pass the same rules as literal options.
 */
export function resolveAttentionOptions(
  nodeId: string,
  options: AttentionOption[] | string | undefined,
  nodeOutputs: ReadonlyMap<string, NodeOutput>
): AttentionOption[] | undefined {
  if (typeof options !== 'string') return options;
  return resolveAttentionField(
    nodeId,
    'options',
    options,
    attentionOptionsSchema,
    'are not a valid option list (an array of { id, label?, does?, value? } with unique kebab-case ids and at least one entry)',
    nodeOutputs
  );
}

/**
 * Resolve the files an attention wait names, from its literal pointers, whose text `render`
 * fills, or from one whole reference. Whether each file is there is the pause's to find out.
 */
function resolveAttentionArtifacts(
  nodeId: string,
  artifacts: ArtifactPointer[] | string | undefined,
  nodeOutputs: ReadonlyMap<string, NodeOutput>,
  render: (text: string) => string
): ArtifactPointer[] | undefined {
  const pointers =
    typeof artifacts === 'string'
      ? resolveAttentionField(
          nodeId,
          'artifacts',
          artifacts,
          z.array(artifactPointerSchema),
          'are not a valid list of artifact pointers (an array of { type, run_id, path })',
          nodeOutputs
        )
      : artifacts?.map(({ type, run_id, path }) => ({
          type,
          run_id: render(run_id),
          path: render(path),
        }));
  return pointers === undefined || pointers.length === 0 ? undefined : pointers;
}

/**
 * Resolve everything an attention wait asks with besides its text when it pauses: its
 * options, its recommendation and the files it names, references read and held to the
 * literal rules, and a recommendation checked against the options as the load check checks
 * literal ones.
 */
export function resolveAttentionDeclaration(
  nodeId: string,
  condition: Extract<WaitCondition, { kind: 'attention' }>,
  nodeOutputs: ReadonlyMap<string, NodeOutput>,
  render: (text: string) => string
): {
  options?: AttentionOption[];
  recommendation?: AttentionRecommendation;
  artifacts?: ArtifactPointer[];
} {
  const declared = resolveAttentionOptions(nodeId, condition.options, nodeOutputs);
  const recommendation =
    typeof condition.recommendation === 'string'
      ? resolveAttentionField(
          nodeId,
          'recommendation',
          condition.recommendation,
          attentionRecommendationSchema,
          'is not a valid recommendation ({ option, why, confidence? })',
          nodeOutputs
        )
      : condition.recommendation;
  const problem = attentionDeclarationProblem({
    form: condition.form,
    ...(declared !== undefined ? { options: declared } : {}),
    ...(recommendation !== undefined ? { recommendation } : {}),
    ...(condition.other === true ? { other: true } : {}),
    ...(condition.deadlineMs !== undefined ? { deadline: true } : {}),
  });
  if (problem !== undefined) throw new Error(`Wait node '${nodeId}': ${problem}`);
  const options =
    condition.other === true ? [...(declared ?? []), OTHER_ATTENTION_OPTION] : declared;
  const artifacts = resolveAttentionArtifacts(nodeId, condition.artifacts, nodeOutputs, render);
  return {
    ...(options !== undefined ? { options } : {}),
    ...(recommendation !== undefined ? { recommendation } : {}),
    ...(artifacts !== undefined ? { artifacts } : {}),
  };
}

/**
 * Resolve a node's AI-configuration text (`systemPrompt:`, `agents.*`), which goes
 * straight to the provider, exactly as a `prompt:` resolves (#2476). Inside a loop_group
 * body this reads the body's scoped `nodeOutputs` and loop scopes, matching every other
 * surface. `listings` are the observations the node materialized before it resolves
 * its provider.
 */
export function aiConfigTextResolver(
  ctx: Pick<
    RunLayersContext,
    | 'workflowRun'
    | 'artifactsDir'
    | 'baseBranch'
    | 'docsDir'
    | 'stateDir'
    | 'nodeOutputs'
    | 'loopBodyScopes'
    | 'inputs'
  >,
  listings: InvocationListings
): (text: string) => string {
  return text =>
    substituteWorkflowVariables(
      text,
      ctx.workflowRun.id,
      ctx.workflowRun.user_message,
      ctx.artifactsDir,
      ctx.baseBranch,
      ctx.docsDir,
      undefined,
      {
        stateDir: ctx.stateDir,
        inputs: ctx.inputs,
        ...listings,
        references: nodeTemplateReferences(text, ctx),
      }
    );
}
