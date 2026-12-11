import type { WorkflowDefinition, WorkflowSource } from './schemas';
import {
  isAgentNode,
  isComposeFanOutNode,
  isExecNode,
  isIncludeDirective,
  isLoopGroupNode,
  isLoopNode,
  isWorkflowNode,
} from './schemas';
import { workflowSourceSchema } from './schemas/workflow';
import { isValidCommandName, MAX_DISCOVERY_DEPTH } from './command-validation';
import { resolveWorkflowName } from './router';

export const PACK_SHARED_DIRECTORY = '.shared';

export const PACK_SHARED_COMMANDS_PATH = `${PACK_SHARED_DIRECTORY}/commands`;
export const PACK_SHARED_SCHEMAS_PATH = `${PACK_SHARED_DIRECTORY}/schemas`;

/**
 * A pack's shared scripts, relative to the pack root. A workflow's named script that its
 * own `scripts/` does not hold resolves here, so several workflows of a pack can run one
 * script file. The workflow's own script wins.
 */
export const PACK_SHARED_SCRIPTS_PATH = `${PACK_SHARED_DIRECTORY}/scripts`;

/** A pack's settings declaration (`pack-settings.ts`), relative to the pack root. */
export const PACK_DECLARATION_PATH = '.pack/pack.yaml';

const PACKAGED_RESOURCE_PREFIX = '__archon_pack__';
const OWNER_SEPARATOR = ':';
const RESOURCE_SEPARATOR = '::';

export interface WorkflowResourceOwner {
  source: WorkflowSource;
  pack: string;
  /** The workflow folder relative to the pack: `<workflow>` or `<group>/<workflow>`. */
  workflow: string;
}

export interface PackagedResourceReference {
  owner: WorkflowResourceOwner;
  name: string;
}

export function isValidWorkflowFolderSegment(segment: string): boolean {
  return (
    isValidCommandName(segment) &&
    !segment.includes(OWNER_SEPARATOR) &&
    !segment.includes(RESOURCE_SEPARATOR)
  );
}

/**
 * Whether `folder` can name a workflow folder of a pack: a pack-relative path of
 * `<workflow>` or, grouped at most `MAX_DISCOVERY_DEPTH` deep, `<group>/<workflow>`.
 */
export function isValidWorkflowFolder(folder: string): boolean {
  const segments = folder.split('/');
  return segments.length <= MAX_DISCOVERY_DEPTH + 1 && segments.every(isValidWorkflowFolderSegment);
}

/**
 * `__archon_pack__<source>:<pack>:<workflow>::<name>`. A grouped workflow folder's segments
 * are joined by `:` there, never `/`, so a reference stays a valid command and script name
 * wherever one is checked.
 */
export function formatPackagedResourceReference(
  owner: WorkflowResourceOwner,
  name: string
): string {
  if (
    !isValidWorkflowFolderSegment(owner.pack) ||
    !isValidWorkflowFolder(owner.workflow) ||
    !isValidCommandName(name)
  ) {
    throw new Error(
      `Invalid packaged resource reference: ${owner.source}:${owner.pack}:${owner.workflow}::${name}`
    );
  }
  const workflow = owner.workflow.split('/').join(OWNER_SEPARATOR);
  return `${PACKAGED_RESOURCE_PREFIX}${owner.source}${OWNER_SEPARATOR}${owner.pack}${OWNER_SEPARATOR}${workflow}${RESOURCE_SEPARATOR}${name}`;
}

export function parsePackagedResourceReference(
  reference: string
): PackagedResourceReference | null {
  if (!reference.startsWith(PACKAGED_RESOURCE_PREFIX)) return null;
  const resourceMarker = reference.indexOf(RESOURCE_SEPARATOR, PACKAGED_RESOURCE_PREFIX.length);
  if (resourceMarker < 0) return null;

  const [source, pack = '', ...folder] = reference
    .slice(PACKAGED_RESOURCE_PREFIX.length, resourceMarker)
    .split(OWNER_SEPARATOR);
  const workflow = folder.join('/');
  const name = reference.slice(resourceMarker + RESOURCE_SEPARATOR.length);
  const parsedSource = workflowSourceSchema.safeParse(source);
  if (
    !parsedSource.success ||
    !isValidWorkflowFolderSegment(pack) ||
    !isValidWorkflowFolder(workflow) ||
    !isValidCommandName(name)
  ) {
    return null;
  }
  return { owner: { source: parsedSource.data, pack, workflow }, name };
}

/**
 * A resource name without its package owner. Discovery qualifies a pack's commands with the
 * owner it was found under; the owner is not part of what runs, so display and telemetry
 * name the bare resource. Unqualified names pass through unchanged.
 */
export function unqualifiedResourceName(reference: string): string {
  return parsePackagedResourceReference(reference)?.name ?? reference;
}

function isNamedScript(script: string): boolean {
  return !script.includes('\n') && !/[;(){}&|<>$`"' ]/.test(script);
}

function qualifyResourceReference(reference: string, owner: WorkflowResourceOwner): string {
  if (parsePackagedResourceReference(reference) !== null) return reference;
  return formatPackagedResourceReference(owner, reference);
}

/**
 * Visit each resource reference of `node` that discovery qualifies to its pack: an agent's
 * command and tool scripts, an exec node's named script, a loop's command, and those of a
 * loop group's children. `rewrite` returns the reference to keep.
 */
function rewriteNodeResources(
  node: WorkflowDefinition['nodes'][number],
  rewrite: (reference: string) => string
): void {
  // An include directive carries no resources of its own.
  if (isIncludeDirective(node)) return;
  if (isAgentNode(node) && node.source.kind === 'command') {
    node.source.name = rewrite(node.source.name);
  }
  if (isAgentNode(node)) {
    for (const tool of Object.values(node.tools ?? {})) {
      tool.script = rewrite(tool.script);
    }
  }
  if (isExecNode(node) && node.runtime !== 'sh' && isNamedScript(node.script)) {
    node.script = rewrite(node.script);
  }
  if (isLoopNode(node) && node.loop.command !== undefined) {
    node.loop.command = rewrite(node.loop.command);
  }
  if (isLoopGroupNode(node)) {
    for (const child of node.loop_group.nodes) rewriteNodeResources(child, rewrite);
  }
}

export function qualifyWorkflowResources(
  workflow: WorkflowDefinition,
  owner: WorkflowResourceOwner
): WorkflowDefinition {
  for (const node of workflow.nodes) {
    rewriteNodeResources(node, reference => qualifyResourceReference(reference, owner));
  }
  return workflow;
}

/**
 * Whether discovered nodes name a resource discovery qualified to a pack: a command or
 * script that resolves only inside that pack.
 */
export function namesPackagedResource(
  nodes: readonly WorkflowDefinition['nodes'][number][]
): boolean {
  let found = false;
  for (const node of nodes) {
    rewriteNodeResources(node, reference => {
      if (parsePackagedResourceReference(reference) !== null) found = true;
      return reference;
    });
  }
  return found;
}

/**
 * Rewrite an installed pack workflow's references to workflows of the same pack from
 * their authored `name:` to their qualified discovery identity: `include:` targets
 * (a fan-out's too), `workflow:` targets, and inputs' `result_of`, `history_of` and
 * `reset_on`, since a run is stored
 * under the qualified name. A name the pack does not hold is left as written. Public
 * identities take precedence over authored aliases, including other packs' entrypoints
 * and targets that failed to load.
 * Cross-pack includes still fail in the pack's own name map; child runs resolve
 * through the catalog.
 *
 * Reports ambiguous authored references and `workflow:` targets that name support
 * workflows. A child run is dispatch; support workflows compose through `include:` only.
 */
export function qualifyPackReferences(
  workflow: WorkflowDefinition,
  qualifiedByName: ReadonlyMap<string, readonly string[]>,
  entrypoints: ReadonlySet<string>,
  publicNames: ReadonlySet<string>
): { supportChildren: string[]; ambiguousReferences: string[] } {
  const supportChildren: string[] = [];
  const ambiguousReferences = new Set<string>();
  const publicWorkflows = [...publicNames].map(name => ({ name }));
  const resolve = (name: string): string | undefined => {
    if (name.includes(':')) {
      return resolveWorkflowName(name, publicWorkflows)?.name;
    }
    const targets = qualifiedByName.get(name);
    if (targets !== undefined && targets.length > 1) {
      ambiguousReferences.add(name);
      return undefined;
    }
    return targets?.[0];
  };
  const visit = (nodes: WorkflowDefinition['nodes']): void => {
    for (const node of nodes) {
      if (isIncludeDirective(node) || isComposeFanOutNode(node)) {
        node.include = resolve(node.include) ?? node.include;
        continue;
      }
      if (isWorkflowNode(node)) {
        const target = resolve(node.workflow);
        if (target !== undefined && !entrypoints.has(target)) supportChildren.push(node.workflow);
        else if (target !== undefined) node.workflow = target;
      }
      if (isLoopGroupNode(node)) visit(node.loop_group.nodes);
    }
  };
  visit(workflow.nodes);
  for (const spec of Object.values(workflow.inputs ?? {})) {
    if (spec.result_of !== undefined) spec.result_of = resolve(spec.result_of) ?? spec.result_of;
    if (spec.history_of !== undefined)
      spec.history_of = resolve(spec.history_of) ?? spec.history_of;
    if (spec.reset_on !== undefined) spec.reset_on = resolve(spec.reset_on) ?? spec.reset_on;
  }
  return { supportChildren, ambiguousReferences: [...ambiguousReferences] };
}
