import type {
  AuthoredNode,
  BindingDirective,
  DagNode,
  DagNodeBase,
  TriggerRule,
  WorkflowBase,
} from './schemas';
import { isIncludeDirective, isLoopGroupNode } from './schemas';
import { LOOP_PREV_OUTPUT_REF_SOURCE, OUTPUT_REF_SOURCE, type JsonValue } from './output-ref';
import type { BoundaryProvenance } from './schemas/node-state';
import type { WorkflowPack } from './schemas/pack-settings';
import type { OpenSetting } from './pack-setting-value';
import type { AskDeclaration } from './schemas/ask-option';

const ENGINE_METADATA = Symbol('archon.engine-metadata');

/**
 * What the engine knows about a step that its author did not write, attached during
 * load-time include expansion. One record under one private symbol: the symbol survives an
 * object spread but stays out of YAML, JSON, API payloads, and persisted workflow
 * definitions.
 *
 * A new value needs a field here and the functions that read and attach it. Copying a step
 * (`cloneNodeWithEngineMetadata`) copies the whole record, so the value survives any depth
 * of including. Two kinds of field need more:
 *   - one that holds steps is copied like `composedFanOutBody`, because `structuredClone`
 *     drops the records of the steps inside it;
 *   - one that holds `$id.output` or `$INPUTS` refs must be visited by BOTH rewrite passes
 *     (`rewriteNodeOutputRefs`, `applyInputsMacro`), or its refs keep their old names.
 */
interface NodeEngineMetadata {
  /**
   * A `loop.command` body as composition compiled it. Holds refs: both rewrite passes
   * visit its prompt through the template walker.
   */
  compiledLoopCommand?: CompiledLoopCommand;
  /**
   * The node-local `with:` map a command node carried before include expansion compiled
   * its body into an inline prompt (#2964). Holds refs: both rewrite passes visit it.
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
  composedBindings?: ComposedBindings;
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
  includeOutputAliases?: IncludeOutputAliases;
  /** A composed node keeps the directory of its declaring home YAML, not its includer's. */
  homeMcpDirectory?: string;
  /**
   * A composed fan-out node's `with:` names that a same-pack include forwarded implicitly
   * as the run's own pack setting (`<name>: $INPUTS.<name>`). See ComposedNodeMeta.forwarded.
   */
  forwardedFanOutWith?: readonly string[];
  /**
   * A composed fan-out node's body, as composition instantiates it once at load. Width is
   * runtime data, but the commands and providers the body's nodes reach are not, so
   * admission and the provider walk check them before any node runs. Every instance runs
   * these nodes under its own prefix.
   */
  composedFanOutBody?: readonly DagNode[];
  /**
   * The properties of a node's output that hold engine asks, each with the declaration its asks
   * are held to. `withEngineResultSchemas` records it where it adds the ask schema, because the
   * schema alone does not say that a property named `asks` is the engine's, and cannot hold every
   * rule of an ask. The output check reads it (`validateNodeOutput`). A map, since an inlined
   * returns node can carry its block's asks property and its includer's.
   */
  engineAsks?: EngineAsks;
  /**
   * The node fields the collapse wrote from the node's own workflow scope, rather than the
   * node declaring them. Resolution reads a value the same either way; this record is what
   * lets a report say where the author wrote it: a provider pushed onto a node is not the
   * node's own `provider:` to warn about, and a field the provider ignores is changed at
   * workflow level. Absent on a node the collapse wrote nothing onto.
   */
  workflowScopedFields?: readonly WorkflowScopedField[];
  /**
   * Where the node was authored. Its `inputs` hold refs and its `boundaries` hold refs and
   * node ids: both rewrite passes visit them.
   */
  composed?: ComposedNodeMeta;
  /**
   * The caller's `with:` entry that chose a block node's resume source, recorded when an
   * include replaces `$INPUTS.<name>` with a node id. A bad source fails the resume checks
   * of the workflow that chose it, and those errors name this entry, which that workflow's
   * author wrote, rather than only the block's internal node. The include id is the one in
   * that workflow, so an outer include does not rename it.
   */
  sessionArgument?: SessionArgument;
}

interface NodeWithEngineMetadata {
  [ENGINE_METADATA]?: Readonly<NodeEngineMetadata>;
}

function readEngineMetadata(node: object): Readonly<NodeEngineMetadata> | undefined {
  return (node as NodeWithEngineMetadata)[ENGINE_METADATA];
}

/**
 * Set one field, or drop it with `undefined`. Always puts a NEW record on the node:
 * `{ ...node }` shares the record with its source, so writing into it would change both.
 */
function setEngineMetadata<K extends keyof NodeEngineMetadata>(
  node: object,
  field: K,
  value: NodeEngineMetadata[K]
): void {
  const current = readEngineMetadata(node);
  if (value === undefined && current?.[field] === undefined) return;
  const next: NodeEngineMetadata = { ...current };
  if (value === undefined) delete next[field];
  else next[field] = value;
  (node as NodeWithEngineMetadata)[ENGINE_METADATA] = next;
}

export type CompiledLoopCommand =
  { prompt: string; error?: never } | { prompt?: never; error: string };

export function readCompiledLoopCommand(node: object): CompiledLoopCommand | undefined {
  return readEngineMetadata(node)?.compiledLoopCommand;
}

export function attachCompiledLoopCommand(node: object, compiled: CompiledLoopCommand): void {
  setEngineMetadata(node, 'compiledLoopCommand', compiled);
}

export type ComposedBindings = Record<string, JsonValue | BindingDirective>;

/** Read a node's surviving node-local bindings. */
export function readComposedBindings(node: object): ComposedBindings | undefined {
  return readEngineMetadata(node)?.composedBindings;
}

/** Attach the bindings a materialized command node must keep. */
export function attachComposedBindings(node: object, bindings: ComposedBindings): void {
  setEngineMetadata(node, 'composedBindings', bindings);
}

export type IncludeOutputAliases = Readonly<Record<string, string>>;

export function readIncludeOutputAliases(node: object): IncludeOutputAliases | undefined {
  return readEngineMetadata(node)?.includeOutputAliases;
}

/** Attach or drop a node's alias map. */
export function setIncludeOutputAliases(
  node: object,
  aliases: IncludeOutputAliases | undefined
): void {
  setEngineMetadata(node, 'includeOutputAliases', aliases);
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

export function readHomeMcpDirectory(node: object): string | undefined {
  return readEngineMetadata(node)?.homeMcpDirectory;
}

export function attachHomeMcpDirectory(node: object, directory: string): void {
  setEngineMetadata(node, 'homeMcpDirectory', directory);
}

export function readForwardedFanOutWith(node: object): readonly string[] {
  return readEngineMetadata(node)?.forwardedFanOutWith ?? [];
}

export function attachForwardedFanOutWith(node: object, names: readonly string[]): void {
  setEngineMetadata(node, 'forwardedFanOutWith', names.length > 0 ? [...names] : undefined);
}

export function readComposedFanOutBody(node: object): readonly DagNode[] | undefined {
  return readEngineMetadata(node)?.composedFanOutBody;
}

export function attachComposedFanOutBody(node: object, body: readonly DagNode[]): void {
  setEngineMetadata(node, 'composedFanOutBody', body);
}

export type EngineAsks = Readonly<Record<string, AskDeclaration>>;

export function readEngineAsks(node: object): EngineAsks | undefined {
  return readEngineMetadata(node)?.engineAsks;
}

export function attachEngineAsks(node: object, asks: EngineAsks): void {
  setEngineMetadata(node, 'engineAsks', asks);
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

export function readWorkflowScopedFields(node: object): readonly WorkflowScopedField[] {
  return readEngineMetadata(node)?.workflowScopedFields ?? [];
}

/** Record the fields the collapse wrote onto a node. */
export function attachWorkflowScopedFields(
  node: object,
  fields: readonly WorkflowScopedField[]
): void {
  setEngineMetadata(node, 'workflowScopedFields', fields.length > 0 ? [...fields] : undefined);
}

/** The node's value of `field` came from its workflow's scope. */
export function isWorkflowScoped(node: object, field: WorkflowScopedField): boolean {
  return readWorkflowScopedFields(node).includes(field);
}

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
  /**
   * The values this include gives to settings of the block's pack that were not known at load.
   * Each node checks them before it runs, and an outer include that makes one known checks it
   * then. They hold refs: both rewrite passes visit them through the template walker. Absent on
   * a loop_group body, whose group was checked before it, in the scope the refs are written for.
   */
  settings?: Record<string, OpenSetting>;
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
 *  - `boundaries` — every enclosing include instance, outermost first, each with its
 *    caller-level activation predicate; one with no `dependsOn` and no `when` always runs.
 *    Non-entry descendants enforce them before their local trigger rule.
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
  boundaries: ComposedBlockBoundary[];
  forwarded?: string[];
}

/** Read a node's composition record. */
export function readComposedMeta(node: object): ComposedNodeMeta | undefined {
  return readEngineMetadata(node)?.composed;
}

export function attachComposedMeta(node: object, meta: ComposedNodeMeta): void {
  setEngineMetadata(node, 'composed', meta);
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

export interface SessionArgument {
  readonly include: string;
  readonly input: string;
}

export function readSessionArgument(node: object): SessionArgument | undefined {
  return readEngineMetadata(node)?.sessionArgument;
}

/** Attach or drop a node's session argument. */
export function setSessionArgument(node: object, argument: SessionArgument | undefined): void {
  setEngineMetadata(node, 'sessionArgument', argument);
}

/** `structuredClone` a node together with its engine metadata, including on loop_group
 * body nodes. */
export function cloneNodeWithEngineMetadata<T extends AuthoredNode>(node: T): T {
  const clone = structuredClone(node);
  copyEngineMetadata(node, clone);
  return clone;
}

/** `structuredClone` drops symbol keys, so the record is copied onto the clone here. */
function copyEngineMetadata(source: AuthoredNode, target: AuthoredNode): void {
  if (isIncludeDirective(source) || isIncludeDirective(target)) return;
  const metadata = readEngineMetadata(source);
  if (metadata !== undefined) {
    const { composedFanOutBody, ...rest } = metadata;
    const copy: NodeEngineMetadata = structuredClone(rest);
    // Each copy gets its own body: a block included at two sites runs in two scopes, and
    // the provider walk and the validator key what they resolve by node object.
    if (composedFanOutBody !== undefined) {
      copy.composedFanOutBody = composedFanOutBody.map(cloneNodeWithEngineMetadata);
    }
    (target as NodeWithEngineMetadata)[ENGINE_METADATA] = copy;
  }
  if (isLoopGroupNode(source) && isLoopGroupNode(target)) {
    for (const [index, sourceChild] of source.loop_group.nodes.entries()) {
      const targetChild = target.loop_group.nodes[index];
      if (targetChild !== undefined) copyEngineMetadata(sourceChild, targetChild);
    }
  }
}
