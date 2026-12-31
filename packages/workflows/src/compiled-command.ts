import type {
  AuthoredDagNode,
  AuthoredNode,
  BindingDirective,
  DagNode,
  DagNodeBase,
  TriggerRule,
  WorkflowBase,
} from './schemas';
import { isIncludeDirective, isLoopGroupNode, isLoopNode } from './schemas';
import { LOOP_PREV_OUTPUT_REF_SOURCE, OUTPUT_REF_SOURCE, type JsonValue } from './output-ref';
import type { BoundaryProvenance } from './schemas/node-state';
import type { WorkflowPack } from './schemas/pack-settings';
import type { AskDeclaration } from './schemas/ask-option';

/** Engine-private per-node metadata attached during load-time include expansion.
 * Symbols survive object spreads but stay out of YAML, JSON, API payloads, and
 * persisted workflow definitions.
 *
 * A symbol does NOT ride `structuredClone`, so every payload declared here has to be
 * re-attached by `cloneNodeWithEngineMetadata` below. A payload that carries refs must
 * also be re-walked by BOTH rewrite passes (`rewriteNodeOutputRefs`, `applyInputsMacro`).
 * A payload that misses either works at one nesting level and silently vanishes at two. */
export const COMPILED_LOOP_COMMAND = Symbol('archon.compiled-loop-command');

export type CompiledLoopCommand =
  | { prompt: string; error?: never }
  | { prompt?: never; error: string };

export interface LoopWithCompiledCommand {
  [COMPILED_LOOP_COMMAND]?: CompiledLoopCommand;
}

/**
 * The node-local `with:` map a command node carried before include expansion compiled
 * its body into an inline prompt (#2964).
 *
 * Composition materializes a command node so the block's refs can be namespaced and its
 * declared inputs bound, which leaves `with:` — a field the schema admits only on the
 * `command` source variant, so an author cannot write it on a prompt node (#2478) —
 * with nowhere to live on the result. Dropping it silently unbound every name the node
 * supplied itself: the compiled body's `$INPUTS.<name>` reached the model as a literal
 * token, or as an empty string when a decoy input had been declared to get past the
 * missing-input check. The executor and the dry-run simulator resolve this payload for a
 * materialized node exactly as they resolve `source.with` for an unmaterialized one, so
 * a binding means the same thing standalone and composed.
 */
export const COMPOSED_BINDINGS = Symbol('archon.composed-bindings');

export type ComposedBindings = Record<string, JsonValue | BindingDirective>;

export interface NodeWithComposedBindings {
  [COMPOSED_BINDINGS]?: ComposedBindings;
}

/** Read a node's surviving node-local bindings. One accessor, so the cast lives in one place. */
export function readComposedBindings(node: object): ComposedBindings | undefined {
  return (node as NodeWithComposedBindings)[COMPOSED_BINDINGS];
}

/** Attach the bindings a materialized command node must keep. @see COMPOSED_BINDINGS */
export function attachComposedBindings(node: object, bindings: ComposedBindings): void {
  (node as NodeWithComposedBindings)[COMPOSED_BINDINGS] = bindings;
}

/**
 * The include ids a command-sourced node can read, each mapped to that include's primary
 * sink (#3972). A command body is not a template slot: it is read only when the node runs
 * standalone, or when an including workflow compiles it, and by then expansion has replaced
 * every include node, so a body's `$<include>.output` would name nothing. Both readers
 * rename those refs through this map first, exactly as expansion renamed an inline prompt's.
 *
 * Its values are ids in the node's own workflow and never need namespacing: an including
 * workflow consumes the map when it compiles the body, and drops it.
 */
const INCLUDE_OUTPUT_ALIASES = Symbol('archon.include-output-aliases');

export type IncludeOutputAliases = Readonly<Record<string, string>>;

interface NodeWithIncludeOutputAliases {
  [INCLUDE_OUTPUT_ALIASES]?: IncludeOutputAliases;
}

export function readIncludeOutputAliases(node: object): IncludeOutputAliases | undefined {
  return (node as NodeWithIncludeOutputAliases)[INCLUDE_OUTPUT_ALIASES];
}

/** Attach or drop a node's alias map. @see INCLUDE_OUTPUT_ALIASES */
export function setIncludeOutputAliases(
  node: object,
  aliases: IncludeOutputAliases | undefined
): void {
  if (aliases === undefined) delete (node as NodeWithIncludeOutputAliases)[INCLUDE_OUTPUT_ALIASES];
  else (node as NodeWithIncludeOutputAliases)[INCLUDE_OUTPUT_ALIASES] = aliases;
}

/**
 * Rename a command body's `$<include>.output` and `$LOOP_PREV.<include>.output` refs to
 * the include's primary sink.
 */
export function resolveIncludeOutputAliases(node: object, body: string): string {
  const aliases = readIncludeOutputAliases(node);
  if (aliases === undefined) return body;
  return body
    .replace(new RegExp(LOOP_PREV_OUTPUT_REF_SOURCE, 'g'), (match, id: string) =>
      Object.hasOwn(aliases, id) ? `$LOOP_PREV.${aliases[id]}.output` : match
    )
    .replace(new RegExp(OUTPUT_REF_SOURCE, 'g'), (match, id: string) =>
      Object.hasOwn(aliases, id) ? `$${aliases[id]}.output` : match
    );
}

// A composed node keeps the directory of its declaring home YAML, not its includer's.
const HOME_MCP_DIRECTORY = Symbol('archon.home-mcp-directory');

interface NodeWithHomeMcpDirectory {
  [HOME_MCP_DIRECTORY]?: string;
}

export function readHomeMcpDirectory(node: object): string | undefined {
  return (node as NodeWithHomeMcpDirectory)[HOME_MCP_DIRECTORY];
}

export function attachHomeMcpDirectory(node: object, directory: string): void {
  (node as NodeWithHomeMcpDirectory)[HOME_MCP_DIRECTORY] = directory;
}

// A composed fan-out node's `with:` names that a same-pack include forwarded implicitly
// as the run's own pack setting (`<name>: $INPUTS.<name>`). See ComposedNodeMeta.forwarded.
const FORWARDED_FAN_OUT_WITH = Symbol('archon.forwarded-fan-out-with');

interface NodeWithForwardedFanOutWith {
  [FORWARDED_FAN_OUT_WITH]?: string[];
}

export function readForwardedFanOutWith(node: object): readonly string[] {
  return (node as NodeWithForwardedFanOutWith)[FORWARDED_FAN_OUT_WITH] ?? [];
}

export function attachForwardedFanOutWith(node: object, names: readonly string[]): void {
  const target = node as NodeWithForwardedFanOutWith;
  if (names.length > 0) target[FORWARDED_FAN_OUT_WITH] = [...names];
  else delete target[FORWARDED_FAN_OUT_WITH];
}

// A composed fan-out node's body, as composition instantiates it once at load. Width is
// runtime data, but the commands and providers the body's nodes reach are not, so
// admission and the provider walk check them before any node runs. Every instance runs
// these nodes under its own prefix.
const COMPOSED_FAN_OUT_BODY = Symbol('archon.composed-fan-out-body');

interface NodeWithComposedFanOutBody {
  [COMPOSED_FAN_OUT_BODY]?: readonly DagNode[];
}

export function readComposedFanOutBody(node: object): readonly DagNode[] | undefined {
  return (node as NodeWithComposedFanOutBody)[COMPOSED_FAN_OUT_BODY];
}

export function attachComposedFanOutBody(node: object, body: readonly DagNode[]): void {
  (node as NodeWithComposedFanOutBody)[COMPOSED_FAN_OUT_BODY] = body;
}

/**
 * The properties of a node's output that hold engine asks, each with the declaration its asks
 * are held to. `withEngineResultSchemas` records it where it adds the ask schema, because the
 * schema alone does not say that a property named `asks` is the engine's, and cannot hold every
 * rule of an ask. The output check reads it (`validateNodeOutput`). A map, since an inlined
 * returns node can carry its block's asks property and its includer's. It carries no refs, so
 * neither rewrite pass walks it.
 */
const ENGINE_ASKS = Symbol('archon.engine-asks');

export type EngineAsks = Readonly<Record<string, AskDeclaration>>;

interface NodeWithEngineAsks {
  [ENGINE_ASKS]?: EngineAsks;
}

export function readEngineAsks(node: object): EngineAsks | undefined {
  return (node as NodeWithEngineAsks)[ENGINE_ASKS];
}

export function attachEngineAsks(node: object, asks: EngineAsks): void {
  (node as NodeWithEngineAsks)[ENGINE_ASKS] = asks;
}

/**
 * Workflow-level fields that describe how a workflow's OWN NODES execute, paired with
 * the node-level field each lands on. Every one has a node-level equivalent the DAG
 * executor reads FIRST (`node.X ?? workflowLevelOptions.X`), so writing the value onto
 * the node is equivalent to the workflow-level path, which is what lets the collapse
 * (`collapseWorkflowScope`) remove the workflow-level layer afterwards.
 *
 * Absent on purpose:
 *   - Run-owned fields (`RUN_OWNED_FIELDS` in `include/workflow-scope.ts`): decisions
 *     belonging to whoever started the run, not to the file that happens to hold a node.
 *     These stay workflow-level, and `archon validate workflows` reports one an include drops.
 *   - `webSearchMode`: node-affecting in spirit but the ONE workflow-level field with
 *     no node-level counterpart (#2556 settled that it keeps none), so there is nowhere
 *     to write it. It is a real hole in the invariant, stated in that report and in
 *     the authoring guide rather than papered over with a node-level field.
 */
export const WORKFLOW_SCOPED_FIELDS = [
  ['provider', 'provider'],
  ['model', 'model'],
  ['effort', 'effort'],
  ['fallbackModel', 'fallbackModel'],
  ['betas', 'betas'],
  ['sandbox', 'sandbox'],
  // The workflow-level default is plural; the node-level field is singular.
  ['persist_sessions', 'persist_session'],
] as const satisfies readonly (readonly [keyof WorkflowBase, keyof DagNodeBase])[];

/** A node field the collapse can write from its workflow's scope. */
export type WorkflowScopedField = (typeof WORKFLOW_SCOPED_FIELDS)[number][1];

/**
 * The node fields the collapse wrote from the node's own workflow scope, rather than the
 * node declaring them. Resolution reads a value the same either way; this record is what
 * lets a report say where the author wrote it: a provider pushed onto a node is not the
 * node's own `provider:` to warn about, and a field the provider ignores is changed at
 * workflow level. Absent on a node the collapse wrote nothing onto.
 */
const WORKFLOW_SCOPED = Symbol('archon.workflow-scoped-fields');

interface NodeWithWorkflowScopedFields {
  [WORKFLOW_SCOPED]?: readonly WorkflowScopedField[];
}

export function readWorkflowScopedFields(node: object): readonly WorkflowScopedField[] {
  return (node as NodeWithWorkflowScopedFields)[WORKFLOW_SCOPED] ?? [];
}

/** Record the fields the collapse wrote onto a node. @see WORKFLOW_SCOPED */
export function attachWorkflowScopedFields(
  node: object,
  fields: readonly WorkflowScopedField[]
): void {
  const target = node as NodeWithWorkflowScopedFields;
  if (fields.length > 0) target[WORKFLOW_SCOPED] = [...fields];
  else delete target[WORKFLOW_SCOPED];
}

/** The node's value of `field` came from its workflow's scope. @see WORKFLOW_SCOPED */
export function isWorkflowScoped(node: object, field: WorkflowScopedField): boolean {
  return readWorkflowScopedFields(node).includes(field);
}

/** @see ComposedNodeMeta */
export const COMPOSED_NODE = Symbol('archon.composed-node');

/**
 * The caller-level predicate that decides whether one include instance is active.
 * Every descendant carries a copy because load-time expansion removes the include node.
 */
interface ComposedBlockBoundaryBase {
  boundary: BoundaryProvenance;
  /** Number of loop bodies crossed since this include was authored. */
  loopDepth?: number;
  dependsOn: string[];
  entryTriggerRules: [TriggerRule, ...TriggerRule[]];
  when?: string;
}

export type ComposedBlockBoundary = ComposedBlockBoundaryBase &
  (
    | {
        /** The node's own trigger/when fields normally enforce this boundary at the entry. */
        isEntry: true;
        /** Resume needs this entry's rule rather than the block-wide rule set. */
        entryTriggerRule: TriggerRule;
      }
    | {
        isEntry: false;
        entryTriggerRule?: never;
      }
  );

/**
 * Per-node record of the workflow a node was AUTHORED in, attached when that
 * workflow is inlined into a parent (#1764). It is what lets a composed node keep
 * behaving like its own file's node instead of the composing parent's:
 *
 *  - `origin` — the authoring workflow's name. Write-once (innermost wins), so a
 *    node nested three files deep still names the file that declared it.
 *  - `nodeId` — the node's id as written in `origin`, before any include prefixed it.
 *    Write-once like `origin`. A loop_group body node records its own id.
 *  - `includes` — the include node ids that brought this node in, as each includer
 *    wrote them, outermost first. Cumulative like `boundaries`: each outer level
 *    prepends its own.
 *  - `inputs` — that workflow's contract-resolved `inputs:` (defaults applied),
 *    delivered to its `bash:`/`script:` nodes as `INPUTS_<UPPER_SNAKE>` env vars.
 *    Write-once for the same reason, and because input names carry no namespace:
 *    two levels both declaring `plan` have no disambiguator, so the inner one wins.
 *  - `blockSessionStart` — no session-starting node runs before this one inside its
 *    block. The executor clears the sequential session cursor at it, so the block's
 *    first AI node begins as coldly as it would standalone, even when the block starts
 *    with a `bash:` or `script:` node.
 *  - `boundaries` — caller-level activation predicates for enclosing include instances,
 *    outermost first. Non-entry descendants enforce them before their local trigger rule.
 *  - `pack` — the pack the authoring workflow was loaded from, which `$PACK_DIR` names.
 *    Write-once like `origin`, and absent when that workflow is not in a pack: the
 *    includer's pack is never this node's.
 *  - `forwarded` — names in `inputs` whose `$INPUTS.<name>` value is the run's own pack
 *    setting, forwarded implicitly by same-pack includes all the way out. Each outer
 *    level keeps a name only when it forwards it too; one it passes explicitly is no
 *    longer the run's setting. A forwarded setting the run has no value for is left
 *    unset, as it is for a node of the run reading it directly. An explicit binding of
 *    an absent input still fails.
 */
export interface ComposedNodeMeta {
  origin: string;
  nodeId: string;
  includes: string[];
  pack?: Pick<WorkflowPack, 'source' | 'key'>;
  inputs?: Record<string, JsonValue>;
  blockSessionStart?: true;
  boundaries?: ComposedBlockBoundary[];
  forwarded?: string[];
}

export interface NodeWithComposedMeta {
  [COMPOSED_NODE]?: ComposedNodeMeta;
}

/** Read a node's composition record. One accessor, so the symbol cast lives in one place. */
export function readComposedMeta(node: object): ComposedNodeMeta | undefined {
  return (node as NodeWithComposedMeta)[COMPOSED_NODE];
}

export interface IncludeCommandReadError {
  kind: 'read_error';
  path: string;
  message: string;
  operation: 'inspect' | 'read';
  cause?: unknown;
}

/**
 * A command body as include expansion reads it. `found` carries the body and the path it is
 * reported at (`<name>.md` for a flat command); `null` is a flat command no scope holds; a
 * packaged command that cannot be used carries the lookup's diagnostic.
 */
export type IncludeCommandContent =
  | { kind: 'found'; path: string; content: string }
  | IncludeCommandReadError
  | { kind: 'empty' | 'not_found'; message: string }
  | null;

export function isIncludeCommandReadError(
  value: IncludeCommandContent | undefined
): value is IncludeCommandReadError {
  return value?.kind === 'read_error';
}

/**
 * The caller's `with:` entry that chose a block node's resume source, recorded when an
 * include replaces `$INPUTS.<name>` with a node id. A bad source fails the resume checks
 * of the workflow that chose it, and those errors name this entry, which that workflow's
 * author wrote, rather than only the block's internal node. The include id is the one in
 * that workflow, so an outer include does not rename it.
 */
const SESSION_ARGUMENT = Symbol('archon.session-argument');

export interface SessionArgument {
  readonly include: string;
  readonly input: string;
}

interface NodeWithSessionArgument {
  [SESSION_ARGUMENT]?: SessionArgument;
}

export function readSessionArgument(node: object): SessionArgument | undefined {
  return (node as NodeWithSessionArgument)[SESSION_ARGUMENT];
}

/** Attach or drop a node's session argument. @see SESSION_ARGUMENT */
export function setSessionArgument(node: object, argument: SessionArgument | undefined): void {
  if (argument === undefined) delete (node as NodeWithSessionArgument)[SESSION_ARGUMENT];
  else (node as NodeWithSessionArgument)[SESSION_ARGUMENT] = argument;
}

/** `structuredClone` a node and re-attach every engine-private payload declared above,
 * including on loop_group body nodes. */
export function cloneNodeWithEngineMetadata<T extends AuthoredNode>(node: T): T {
  const clone = structuredClone(node);
  preserveEngineMetadata(node, clone);
  return clone;
}

function preserveEngineMetadata(source: AuthoredNode, target: AuthoredNode): void {
  if (isIncludeDirective(source) || isIncludeDirective(target)) return;
  const homeMcpDirectory = readHomeMcpDirectory(source);
  if (homeMcpDirectory !== undefined) attachHomeMcpDirectory(target, homeMcpDirectory);
  const meta = readComposedMeta(source);
  if (meta !== undefined) {
    (target as DagNode & NodeWithComposedMeta)[COMPOSED_NODE] = structuredClone(meta);
  }
  const bindings = readComposedBindings(source);
  if (bindings !== undefined) attachComposedBindings(target, structuredClone(bindings));
  setIncludeOutputAliases(target, readIncludeOutputAliases(source));
  setSessionArgument(target, readSessionArgument(source));
  attachForwardedFanOutWith(target, readForwardedFanOutWith(source));
  attachWorkflowScopedFields(target, readWorkflowScopedFields(source));
  const engineAsks = readEngineAsks(source);
  if (engineAsks !== undefined) attachEngineAsks(target, engineAsks);
  // Each copy gets its own body: a block included at two sites runs in two scopes, and
  // the provider walk and the validator key what they resolve by node object.
  const fanOutBody = readComposedFanOutBody(source);
  if (fanOutBody !== undefined) {
    attachComposedFanOutBody(target, fanOutBody.map(cloneNodeWithEngineMetadata));
  }
  preserveCompiledLoopCommand(source, target);
  if (isLoopGroupNode(source) && isLoopGroupNode(target)) {
    for (const [index, sourceChild] of source.loop_group.nodes.entries()) {
      const targetChild = target.loop_group.nodes[index];
      if (targetChild !== undefined) preserveEngineMetadata(sourceChild, targetChild);
    }
  }
}

function preserveCompiledLoopCommand(source: AuthoredDagNode, target: AuthoredDagNode): void {
  if (isLoopNode(source) && isLoopNode(target)) {
    const compiled = (source.loop as typeof source.loop & LoopWithCompiledCommand)[
      COMPILED_LOOP_COMMAND
    ];
    if (compiled !== undefined) {
      (target.loop as typeof target.loop & LoopWithCompiledCommand)[COMPILED_LOOP_COMMAND] =
        structuredClone(compiled);
    }
  }
}
