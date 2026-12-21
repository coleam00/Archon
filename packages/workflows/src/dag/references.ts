import type { z } from 'zod';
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
  isAbsentInputForward,
  resolveInputValue,
} from '../output-ref';
import { readComposedMeta } from '../compiled-command';
import {
  type ExecNodeEnvironmentContext,
  buildExecNodeEnvironment,
  hostCliEnvironment,
} from '../exec-environment';
import {
  currentNodeScratchDir,
  substituteWorkflowVariables,
  type TemplateReferences,
} from '../workflow-variables';
import { deliverNodeEnvironment } from '../env-delivery';
import type { ExecInputSource } from '../exec-input-validation';
import {
  type AttentionOption,
  type AttentionRecommendation,
  OTHER_ATTENTION_OPTION,
  attentionDeclarationProblem,
  attentionOptionsSchema,
  attentionRecommendationSchema,
  type WaitCondition,
} from '../schemas/wait-node';
import { getLog } from './log';
import type { RunLayersContext } from './run-context';
import { type LoopBodyScope, loopScopeTokens, substituteLoopBodyText } from './loop-scope';
import { shellQuoteOrFile } from './shell-quote';

/**
 * Resolve this run's named inputs (#2470) from its row's `metadata.inputs`. A fresh run
 * writes its complete `$INPUTS` there when it starts (pack settings, declared defaults,
 * supplied values); a `workflow:` child's parent first stamps its `with:` map there at
 * spawn. Threaded into every AI/prompt substitution so `$INPUTS.<name>`
 * resolves, and mangled to `INPUTS_<UPPER_SNAKE>` env vars for bash/script nodes.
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
  workflowRun: Pick<WorkflowRun, 'id' | 'user_message' | 'metadata'>;
  artifactsDir: string;
  stateDir: string;
  baseBranch: string;
  docsDir: string;
  issueContext?: string;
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
 *     into a shell or script: the include `$INPUTS` macro rewrites a bash body to a quoted
 *     reference to it and refuses an inline script body (#2115). A directive (#5760) resolves.
 *   - node-local `with:` bindings on script nodes (#2637), the nearest contract.
 *
 * A composed value resolves like a `workflow:` node's `with:` template — workflow variables
 * (NOT shell-safe: these become env values, never shell source) and `$node.output` refs —
 * resolved here rather than at load because a value may hold
 * `$ARTIFACTS_DIR` or a ref that only exists at run time. Values are never shell-escaped:
 * the env bag is itself the injection-safe channel (#2115), which is why they never touch
 * the script source.
 *
 * `runInputs` is explicit for the same reason as in {@link resolveNodeBindings}: the
 * dry-run simulator builds the bag with this function and passes its effective input map,
 * so the preview cannot drift from the real run.
 */
export function inputEnvVars(
  node: DagNode,
  ctx: ShellInputContext,
  runInputs: Record<string, JsonValue> | undefined = resolveRunInputs(ctx.workflowRun)
): NodeInputEnvironment {
  const env: NodeJS.ProcessEnv = {};
  const names = new Map<string, string>();
  const set = (name: string, text: string): void => {
    env[inputEnvKey(name)] = text;
    names.set(inputEnvKey(name), name);
  };
  for (const [name, value] of Object.entries(runInputs ?? {})) {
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
      !isAbsentInputForward(name, value, runInputs, composed?.forwarded ?? [])
    )
      set(name, composedInputText(node.id, name, value, ctx, runInputs));
  }
  // Node-local bindings (#2637): a script node's own `with:` map, the NEAREST source, so it
  // wins over composed and run inputs. Resolution failures throw and fail the node.
  if (ownWith !== undefined) {
    for (const [name, value] of Object.entries(
      resolveNodeBindings(node.id, ownWith, ctx, runInputs)
    )) {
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

/** Only strings carry templates/refs; a directive resolves; other typed values pass as-is. */
function composedInputText(
  nodeId: string,
  name: string,
  value: JsonValue,
  ctx: ShellInputContext,
  runInputs: Record<string, JsonValue> | undefined
): string {
  if (typeof value === 'string') return resolveValueTemplate(value, ctx, runInputs);
  if (isBindingDirectiveShape(value))
    return canonicalValueText(resolveBindingDirective(nodeId, name, value, ctx));
  return canonicalValueText(value);
}

/**
 * The env of every bash, script and until_bash process. Project env cannot shadow inputs,
 * engine-owned delivery keys (#2115), or the host CLI (#6525). The engine-built part goes
 * through {@link deliverNodeEnvironment}, which moves a value too large for the
 * environment to a file and refuses a literal read of it in `source`, the node's own body.
 */
export async function buildNodeShellEnvironment(
  node: DagNode,
  source: ExecInputSource,
  ctx: ShellInputContext & Pick<RunLayersContext, 'execContext'>,
  envVars: NodeJS.ProcessEnv | undefined,
  executionContext: Omit<ExecNodeEnvironmentContext, 'inputEnvKeys'>
): Promise<NodeJS.ProcessEnv> {
  const inputs = inputEnvVars(node, ctx);
  const managed = await deliverNodeEnvironment(
    {
      ...inputs.env,
      ...buildExecNodeEnvironment({ ...executionContext, inputEnvKeys: Object.keys(inputs.env) }),
    },
    { nodeId: node.id, source, names: inputs.names, scratchDir: currentNodeScratchDir() }
  );
  return {
    ...envVars,
    ...managed,
    ...hostCliEnvironment(ctx.execContext, envVars ?? {}),
  };
}

/**
 * The logical value of one whole `$node.output[.field]` reference (#2637): the
 * producer's parsed structured payload when it has one (else its output text) for
 * the unfielded form, and the raw field value under the strict no-silent-drop
 * contract for the fielded form (declared-optional-absent → '').
 *
 * A failed producer never resolves here, fielded or not (#2713): `resolveBindingDirective`
 * already guards its own call below before reaching this function, so the check below only
 * ever fires for this function's OTHER caller, `resolveWorkflowValue`'s whole-ref tier — the
 * plain (non-directive) `with:` value on a script/command node, a `workflow:` node's `with:`,
 * or `fan_out`'s static `with:`, none of which had #2710's guard. Routes through
 * `assertProducerNotFailed` in output-ref.ts (#2722), which every other whole-text reader
 * of `nodeOutputs` shares.
 */
export function wholeRefLogicalValue(
  producer: NodeOutput,
  nodeId: string,
  field: string | undefined,
  reference: string
): JsonValue {
  if (field === undefined) {
    assertProducerNotFailed(
      producer,
      failed =>
        `Binding value '$${nodeId}.output' references node '${nodeId}', but it failed ` +
        `(${failed.error}), so its output cannot be trusted. Fix the failure, or guard ` +
        "the referencing node with a 'when:' condition that excludes the failed branch."
    );
    const structured = 'structuredOutput' in producer ? producer.structuredOutput : undefined;
    // Provider payloads are ajv-validated / DB-round-tripped JSON, so the cast
    // asserts what production already guarantees.
    return structured !== undefined ? (structured as JsonValue) : producer.output;
  }
  // A failed producer's fielded form is rejected inside resolveNodeOutputField itself
  // (#2713) — the same 'producer-failed' guard as the unfielded branch above.
  const resolution = resolveNodeOutputField(producer, nodeId, field, reference);
  return resolution.kind === 'empty' ? '' : (resolution.value as JsonValue);
}

/**
 * Resolve one `with:` value to its logical JSON value (#2637).
 *
 * Three tiers, in order:
 *  - a non-string literal (boolean/number/null/array/object) passes through as-is;
 *  - a string that is EXACTLY one whole `$INPUTS.<name>` or `$node.output[.field]`
 *    reference resolves to the LOGICAL value (type preserved);
 *  - any other string is a template: text substitution (workflow vars and
 *    `$node.output` refs), exactly as `input:` resolves.
 *
 * `strictWholeRef` selects the unknown-producer posture for the unfielded whole-ref
 * form: node-local bindings are a new surface and FAIL (with a did-you-mean hint);
 * `workflow:`/fan-out `with:` values keep the template path's historical lenient ''
 * so pre-#2637 workflows resolve byte-identically. Fielded refs fail everywhere.
 */
export function resolveWorkflowValue(
  rawValue: JsonValue,
  ctx: ShellInputContext,
  runInputs: Record<string, JsonValue> | undefined,
  strictWholeRef: boolean
): JsonValue {
  if (typeof rawValue !== 'string') return rawValue;
  const inputsName = parseWholeInputsRef(rawValue);
  if (inputsName !== undefined) return resolveInputValue(inputsName, runInputs);
  const wholeRef = parseWholeOutputRef(rawValue);
  if (wholeRef !== undefined) {
    const producer = ctx.nodeOutputs.get(wholeRef.nodeId);
    if (producer !== undefined) {
      return wholeRefLogicalValue(producer, wholeRef.nodeId, wholeRef.field, rawValue.trim());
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
    // Lenient legacy surface: fall through to the template path, which resolves the
    // unknown whole-text ref to '' with a warn — byte-identical to pre-#2637.
  }
  return resolveValueTemplate(rawValue, ctx, runInputs);
}

/**
 * Resolve a value template (a `with:` value, a composed input) to text: workflow variables
 * — never shell-safe, a value is delivered as data, not shell source — and `$node.output`
 * references, in one pass.
 */
export function resolveValueTemplate(
  template: string,
  ctx: ShellInputContext,
  runInputs: Record<string, JsonValue> | undefined
): string {
  return substituteWorkflowVariables(
    template,
    ctx.workflowRun.id,
    ctx.workflowRun.user_message,
    ctx.artifactsDir,
    ctx.baseBranch,
    ctx.docsDir,
    ctx.issueContext,
    undefined,
    {
      stateDir: ctx.stateDir,
      inputs: runInputs,
      references: nodeTemplateReferences(template, ctx),
    }
  ).prompt;
}

/**
 * Resolve a command/script node's node-local `with:` map (#2637) to logical values.
 *
 * A plain-object value is the explicit binding directive `{ from, if_skipped? }`:
 * `from` reads one whole upstream ref; a producer that did not run (skipped or
 * pending — reachable under `trigger_rule: all_done` across a skipped branch)
 * takes `if_skipped` instead, and without one the node fails with the fix named.
 * A typed-outputs directive `{ outputs }` never reaches here unresolved: `bindTypedOutputs`
 * has already replaced it with its array, which passes through as a literal.
 * Everything else resolves through {@link resolveWorkflowValue} in strict mode.
 * The loader guarantees bound producers are upstream `depends_on`, so resolution
 * here is a per-node pre-step with no new scheduling.
 *
 * `runInputs` is explicit (not derived from ctx) so the dry-run simulator can pass
 * its effective input map — its synthetic context carries no run metadata. Exported
 * for that simulator only; it must resolve bindings with THIS function so preview
 * and execution cannot drift (#2637 R2).
 */
export function resolveNodeBindings(
  consumerId: string,
  withMap: Record<string, JsonValue | BindingDirective>,
  ctx: ShellInputContext,
  runInputs: Record<string, JsonValue> | undefined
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
        : resolveWorkflowValue(rawValue, ctx, runInputs, true);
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
        "Declare 'if_skipped:' on the binding to supply a default for that branch, or " +
        `guard '${consumerId}' with a 'when:' condition.`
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
  // A `.field` ref that resolves to no output (for example, a programmatically
  // constructed definition that bypassed discovery, or a real producer whose
  // output is unavailable on this execution path) fails the consuming node loudly,
  // matching the strict
  // no-silent-drop posture for known-producer field access below. The whole-text
  // `$id.output` form stays lenient ('') by default as a long-documented surface.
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
 * Unsupported output paths are rejected on the template itself, never on a value
 * substituted into it.
 */
export function nodeTemplateReferences(
  template: string,
  sources: TemplateSources,
  surface: TextSurface = 'prompt',
  options: { artifactsDir?: string; requiredContext?: RequiredOutputRefContext } = {}
): TemplateReferences {
  assertSupportedOutputRefs(template);
  return {
    before: sources.loopBodyScopes.flatMap(scope => loopScopeTokens(scope, surface)),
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
 * Substitute an attention wait's message: node outputs, enclosing loop scopes and
 * `$INPUTS`, and no other workflow variable. The dry run renders the same field through
 * this function so its preview cannot drift from what the operator receives.
 */
export function substituteWaitMessage(
  text: string,
  sources: TemplateSources,
  inputs: Record<string, JsonValue> | undefined
): string {
  const { before, after } = nodeTemplateReferences(text, sources);
  return substituteTemplate(text, [...before, inputRefToken(inputs), ...after]);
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
 * Resolve everything an attention wait asks with when it pauses: its options and its
 * recommendation, references read and held to the literal rules, and the two checked
 * against each other as the load check checks literal ones.
 */
export function resolveAttentionDeclaration(
  nodeId: string,
  condition: Extract<WaitCondition, { kind: 'attention' }>,
  nodeOutputs: ReadonlyMap<string, NodeOutput>
): { options?: AttentionOption[]; recommendation?: AttentionRecommendation } {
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
  });
  if (problem !== undefined) throw new Error(`Wait node '${nodeId}': ${problem}`);
  const options =
    condition.other === true ? [...(declared ?? []), OTHER_ATTENTION_OPTION] : declared;
  return {
    ...(options !== undefined ? { options } : {}),
    ...(recommendation !== undefined ? { recommendation } : {}),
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
    | 'issueContext'
    | 'stateDir'
    | 'nodeOutputs'
    | 'loopBodyScopes'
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
      ctx.issueContext,
      undefined,
      {
        stateDir: ctx.stateDir,
        inputs: resolveRunInputs(ctx.workflowRun),
        ...listings,
        references: nodeTemplateReferences(text, ctx),
      }
    ).prompt;
}
