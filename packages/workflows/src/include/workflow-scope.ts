import type {
  AuthoredDagNode,
  AuthoredNode,
  IncludeDroppedFields,
  ResolvedWorkflow,
  WorkflowDefinition,
} from '../schemas';
import {
  isComposeFanOutNode,
  isIncludeDirective,
  isLoopGroupNode,
  isPersistableNode,
} from '../schemas';
import {
  WORKFLOW_SCOPED_FIELDS,
  type WorkflowScopedField,
  attachWorkflowScopedFields,
  cloneNodeWithEngineMetadata,
} from '../compiled-command';
import { providerInvocation } from '../dag/capability-preflight';
import { RUN_BUDGET_LIMITS } from '../loader/contracts';
import { attachAuthoredWorkflowModel } from '../node-model-resolution';

/**
 * `model:` travels only to nodes that will run on the workflow's OWN provider.
 *
 * The executor applies a workflow-level model as `node.model ?? (provider ===
 * workflowProvider ? workflowModel : <that provider's configured default>)`, so a node
 * switching provider never inherits the other provider's model string. Copying the model
 * onto such a node unconditionally would hand `gpt-5.6-sol` to Claude — a behaviour change
 * dressed up as a no-op.
 *
 * When the workflow declares no `provider:`, its effective provider is decided at RUN time
 * — by `config.assistant`, or by the provider a tier/`@alias` `model:` resolves to under
 * the acting user's own prefs. Load time can see none of that, so a node that names a
 * provider explicitly is treated as naming a DIFFERENT one. That is the fail-safe
 * direction (never hand one provider's model string to another), and it is a real, if
 * narrow, divergence from the pre-collapse chain:
 *
 *   workflow: { model: large }            # tier resolves to codex at run time
 *   node:     { provider: codex }         # names that same provider explicitly
 *
 * The old chain compared the node against the RESOLVED workflow provider, matched, and
 * passed the tier's model down. The collapse cannot, so this node falls back to codex's
 * configured default model instead. Resolving tiers here is not the fix — it would freeze
 * per-user model preferences at discovery time, which is worse. Move the `model:` onto the
 * node if you need it there. Zero nodes across the 58 workflows in this repo hit it.
 */
function workflowModelTravelsTo(scope: Record<string, unknown>, node: AuthoredDagNode): boolean {
  const nodeProvider = (node as unknown as Record<string, unknown>).provider;
  return nodeProvider === undefined || nodeProvider === scope.provider;
}

/**
 * Write a workflow's own node-affecting config onto its own nodes, where absent.
 *
 * `insideLoopGroup` marks the recursion into a `loop_group` body. A body is NOT simply a
 * nested node list: the executor builds it its own context with `workflowPersistSessions:
 * false` (dag-executor.ts), so a workflow-level `persist_sessions: true` has never reached
 * a body node. Pushing it there would make the collapse *grant* cross-run session
 * persistence a body never had — and `nodeUsesPersistedScope` reads the node value first,
 * so the executor's deliberate `false` would be overridden rather than consulted.
 */
function pushWorkflowScopeOntoNodes(
  scope: Record<string, unknown>,
  nodes: readonly AuthoredNode[],
  insideLoopGroup = false
): void {
  for (const node of nodes) {
    // An include directive carries no execution surface of its own — its target's
    // nodes are collapsed against THEIR file, and inlining happens after this pass.
    if (isIncludeDirective(node)) continue;
    pushWorkflowScopeOntoNode(scope, node, insideLoopGroup);
    if (isLoopGroupNode(node)) {
      pushWorkflowScopeOntoNodes(scope, node.loop_group.nodes, true);
    }
  }
}

function pushWorkflowScopeOntoNode(
  scope: Record<string, unknown>,
  node: AuthoredDagNode,
  insideLoopGroup: boolean
): void {
  // Workflow-level AI config means something only on a node that reaches a provider;
  // anywhere else it would be inert, and a report would read it as the node's own.
  if (providerInvocation(node).kind === 'none') return;
  const target = node as unknown as Record<string, unknown>;
  const pushed: WorkflowScopedField[] = [];
  for (const [wfKey, nodeKey] of WORKFLOW_SCOPED_FIELDS) {
    const value = scope[wfKey];
    if (value === undefined) continue;
    if (target[nodeKey] !== undefined) continue; // the node's own value always wins
    if (!workflowFieldTravelsTo(scope, nodeKey, node, insideLoopGroup)) continue;
    target[nodeKey] = value;
    pushed.push(nodeKey);
  }
  // Only when something was pushed: collapsing a collapsed workflow pushes nothing and
  // must keep the record the first collapse wrote.
  if (pushed.length > 0) attachWorkflowScopedFields(node, pushed);
}

function workflowFieldTravelsTo(
  scope: Record<string, unknown>,
  nodeKey: WorkflowScopedField,
  node: AuthoredDagNode,
  insideLoopGroup: boolean
): boolean {
  if (nodeKey === 'model') return workflowModelTravelsTo(scope, node);
  // `persist_session` only means something on a node that takes an AI turn and can
  // resume one, and never inside a loop_group body (see pushWorkflowScopeOntoNodes).
  // A `context: same` node carries its own cross-run continuity and refuses both.
  if (nodeKey === 'persist_session')
    return !insideLoopGroup && isPersistableNode(node) && node.context !== 'same';
  return true;
}

/**
 * Collapse a workflow's node-affecting scope onto its own nodes and REMOVE that scope
 * from the definition — the load-time transform behind "a workflow runs as authored"
 * (#1764).
 *
 * The removal is the load-bearing half, not a tidy-up. Push-down alone leaves a node
 * that declares nothing free to fall back to `workflowLevelOptions`, which after
 * inlining belongs to whichever file composed it — so a block declaring no provider at
 * all still runs on the parent's. With the layer gone
 * such a node resolves from config, tier presets and user prefs at run time, exactly as
 * it would standalone.
 *
 * Runs on EVERY workflow, not only composed ones: a workflow must not behave differently
 * depending on whether it happens to contain an `include:`. That is why the old
 * byte-for-byte fast path for include-free workflows had to go.
 */
export function collapseWorkflowScope(
  raw: Omit<WorkflowDefinition, 'nodes'> & {
    readonly nodes: readonly AuthoredNode[];
  }
): WorkflowDefinition {
  const collapsed: WorkflowDefinition = {
    ...raw,
    nodes: raw.nodes.map(cloneNodeWithEngineMetadata),
  };
  const scope = collapsed as unknown as Record<string, unknown>;
  pushWorkflowScopeOntoNodes(scope, collapsed.nodes);
  // Deleted rather than set to `undefined` so the collapsed definition has the shape a
  // workflow that never declared these would have — it is spread into the expanded result
  // and serialized by the workflows API, and a present-but-undefined key survives both.
  // The key set is this module's own const tuple list, never caller input.
  for (const [wfKey] of WORKFLOW_SCOPED_FIELDS) {
    delete scope[wfKey];
  }
  // A `provider:` the workflow's `model:` overrides is one mistake at workflow level, so
  // validate and the run report it there; they read what the author wrote from here.
  if (raw.provider !== undefined || raw.model !== undefined) {
    attachAuthoredWorkflowModel(collapsed, { provider: raw.provider, model: raw.model });
  }
  return collapsed;
}

/** Workflow-level keys an include does not drop. */
type KeptByInclude =
  // The block's identity, and the nodes that are inlined.
  | 'name'
  | 'description'
  | 'nodes'
  // Consumed: `returns` picks the block's result, `inputs` checks the caller's `with:`, and
  // `requires` joins the including workflow's own.
  | 'returns'
  | 'inputs'
  | 'requires'
  // Part of `returns:`. The outcome of a run is the including workflow's to declare.
  | 'result'
  // Set by the engine, or never set.
  | 'plan'
  | 'pack'
  | 'prompt'
  // About the file on its own: labels, a notice for starting it, words for it as a stage.
  | 'tags'
  | 'deprecated'
  | 'display';

/** Fields that belong to the run, so an include drops them. */
type RunOwnedField = Exclude<
  keyof ResolvedWorkflow,
  KeptByInclude | (typeof WORKFLOW_SCOPED_FIELDS)[number][0]
>;

/**
 * What applies to a run whose workflow does not set the field: `unset` completes a sentence
 * that starts with the field's name, and `default` is the value it equals, when it has one.
 * A new workflow-level field fails the type-check here until it is classified.
 */
const RUN_OWNED_FIELDS: Record<RunOwnedField, { default?: boolean; unset: string }> = {
  worktree: { unset: 'is left to how the run is started' },
  container: {
    unset:
      "is left to the start and the project's config, and a container run asks before it writes back",
  },
  budget: { unset: `sets no ceiling (${RUN_BUDGET_LIMITS})` },
  mutates_checkout: {
    default: true,
    unset: 'is true, so runs that share a checkout wait for each other',
  },
  resource: { unset: 'holds no slot, unless what starts the run names one' },
  observes: { default: false, unset: 'is false, so a run on an item is a step of that item' },
  // Not a run's decision, but it has no node field to travel to (#2556).
  webSearchMode: { unset: "comes from the config, else is Codex's default" },
};

/**
 * What `workflow`'s includes drop, one entry per included workflow. An included workflow's
 * own includes are reported on it, not here.
 *
 * A field `workflow` sets itself is left out even when the values differ: what the including
 * workflow states is the run's own decision, as a node's own value is in the collapse above.
 * Reporting a difference would tell a workflow that writes to its checkout and includes a
 * read-only block that it is ignoring something, when it has decided.
 */
export function droppedByIncludes(
  workflow: WorkflowDefinition,
  workflowsByName: ReadonlyMap<string, WorkflowDefinition>
): IncludeDroppedFields[] {
  return [...includedNames(workflow.nodes)].flatMap(name => {
    const block = workflowsByName.get(name);
    if (block === undefined) return [];
    const fields = (Object.keys(RUN_OWNED_FIELDS) as RunOwnedField[])
      .filter(
        field =>
          block[field] !== undefined &&
          block[field] !== RUN_OWNED_FIELDS[field].default &&
          workflow[field] === undefined
      )
      .map(field => ({ field, unset: RUN_OWNED_FIELDS[field].unset }));
    return fields.length === 0 ? [] : [{ block: name, fields }];
  });
}

/** The workflows a node list includes, `loop_group` bodies and fan-out includes too. */
function includedNames(nodes: readonly AuthoredNode[]): Set<string> {
  return new Set(
    nodes.flatMap(node => {
      if (isIncludeDirective(node) || isComposeFanOutNode(node)) return [node.include];
      return isLoopGroupNode(node) ? [...includedNames(node.loop_group.nodes)] : [];
    })
  );
}
