import { type ProviderRegistry } from '@archon/provider-contract';
import {
  createLogger,
  isTelemetryDisabled,
  type PromptCharsBucket,
  type WorkflowAncestryProperties,
  type WorkflowInvokedProperties,
  type WorkflowNodeType,
  type WorkflowShapeProperties,
  type WorkflowTelemetrySource,
} from '@archon/paths';
import { basename } from 'node:path';
import {
  BUNDLED_WORKFLOWS,
  BUNDLED_WORKFLOW_OWNERS,
  BUNDLED_WORKFLOW_PATHS,
} from './defaults/bundled-defaults';
import { expandWorkflowIncludes } from './include-expander';
import { collectFileBackedCommandNames } from './command-file';
import { resolveEmbeddedPackagedCommand } from './packaged-command';
import { includeCommandContent } from './workflow-discovery/command-scan';
import { packagedResolution } from './command-resolution';
import type { IncludeCommandContent } from './compiled-command';
import { parseBundledWorkflow } from './workflow-discovery/scopes';
import {
  parsePackagedResourceReference,
  qualifyWorkflowResources,
  unqualifiedResourceName,
} from './packaged-workflow';
import type { DagNode } from './schemas/dag-node';
import type { ResolvedWorkflow, WorkflowDefinition } from './schemas/workflow';
import { telemetryNodeType } from './telemetry-node-type';

/** Every node, loop_group bodies included, with its path-qualified id. */
function flattenNodes(nodes: readonly DagNode[], prefix = ''): { path: string; node: DagNode }[] {
  return nodes.flatMap(node => {
    const path = prefix + node.id;
    const body =
      node.kind === 'loop_group'
        ? flattenNodes(node.loop_group.nodes as readonly DagNode[], `${path}/`)
        : [];
    return [{ path, node }, ...body];
  });
}

// A project copy of a bundled pack workflow names the same command with a different owner,
// so telemetry counts the bare name.
function commandOf(node: DagNode): string | undefined {
  if (node.kind === 'agent' && node.source.kind === 'command')
    return unqualifiedResourceName(node.source.name);
  if (node.kind === 'loop' && node.loop.command !== undefined)
    return unqualifiedResourceName(node.loop.command);
  return undefined;
}

function inlinePromptOf(node: DagNode): string | undefined {
  if (node.kind === 'agent' && node.source.kind === 'inline') return node.source.prompt;
  if (node.kind === 'loop') return node.loop.prompt;
  return undefined;
}

export function promptCharsBucket(chars: number): PromptCharsBucket {
  if (chars === 0) return 'none';
  if (chars < 1_000) return 'lt_1k';
  if (chars < 5_000) return '1k_5k';
  if (chars < 20_000) return '5k_20k';
  return 'gte_20k';
}

export function describeWorkflowShape(workflow: ResolvedWorkflow): WorkflowShapeProperties {
  const all = flattenNodes(workflow.nodes);
  const nodeCounts: Partial<Record<WorkflowNodeType, number>> = {};
  const commands = new Set<string>();
  let promptChars = 0;
  for (const { node } of all) {
    const type = telemetryNodeType(node);
    nodeCounts[type] = (nodeCounts[type] ?? 0) + 1;
    const command = commandOf(node);
    if (command !== undefined) commands.add(command);
    promptChars += inlinePromptOf(node)?.length ?? 0;
  }
  const dependents = new Map<string, number>();
  for (const node of workflow.nodes)
    for (const dep of node.depends_on ?? []) dependents.set(dep, (dependents.get(dep) ?? 0) + 1);
  return {
    nodeCounts,
    graphDepth: workflow.plan.layers.length,
    maxFanOut: Math.max(0, ...dependents.values()),
    commandRefs: commands.size,
    promptCharsBucket: promptCharsBucket(promptChars),
  };
}

/**
 * Structural signature compared in memory only; it never leaves this module. Two
 * workflows with equal signatures have the same graph and the same node bodies.
 */
function signatureOf(workflow: Pick<ResolvedWorkflow, 'nodes'>): string[] {
  return flattenNodes(workflow.nodes).map(({ path, node }) =>
    JSON.stringify([
      path,
      telemetryNodeType(node),
      [...(node.depends_on ?? [])].sort(),
      commandOf(node) ??
        inlinePromptOf(node) ??
        (node.kind === 'exec' ? unqualifiedResourceName(node.script) : null),
    ])
  );
}

interface BundledSignature {
  name: string;
  ids: ReadonlySet<string>;
  signature: readonly string[];
}

/**
 * The bundled workflows as shipped: parsed, pack-owned resources qualified, and includes
 * expanded against the shipped command bodies, own and shared. A copy is compared
 * with what Archon ships, not with this install's command overrides: an override changes
 * the prompts the copy runs, so such a copy is truthfully `modified`. Built once per
 * registry, in memory. A bundled workflow that fails to parse with the supplied registry
 * or expand is left out.
 */
const bundledSignatures = new WeakMap<ProviderRegistry, readonly BundledSignature[]>();

function getBundledSignatures(providers: ProviderRegistry): readonly BundledSignature[] {
  const cached = bundledSignatures.get(providers);
  if (cached) return cached;
  const rawByName = new Map<string, WorkflowDefinition>();
  for (const [key, content] of Object.entries(BUNDLED_WORKFLOWS)) {
    const path = BUNDLED_WORKFLOW_PATHS[key];
    const owner = BUNDLED_WORKFLOW_OWNERS[key];
    const { workflow } = parseBundledWorkflow(
      { providers },
      content,
      path ? basename(path) : `${key}.yaml`,
      owner
    );
    if (!workflow || rawByName.has(workflow.name)) continue;
    if (owner) qualifyWorkflowResources(workflow, { source: 'bundled', ...owner });
    rawByName.set(workflow.name, workflow);
  }
  const { workflows } = expandWorkflowIncludes(
    rawByName,
    collectBundledCommands(rawByName.values())
  );
  const signatures = [...workflows.values()].map(workflow => ({
    name: workflow.name,
    ids: new Set(flattenNodes(workflow.nodes).map(entry => entry.path)),
    signature: signatureOf(workflow),
  }));
  bundledSignatures.set(providers, signatures);
  return signatures;
}

function collectBundledCommands(
  workflows: Iterable<WorkflowDefinition>
): ReadonlyMap<string, IncludeCommandContent> {
  const commands = new Map<string, IncludeCommandContent>();
  for (const workflow of workflows) {
    for (const name of collectFileBackedCommandNames(workflow.nodes)) {
      if (commands.has(name)) continue;
      // Every bundled command a build ships is packaged; a flat name resolves to nothing.
      const packaged = parsePackagedResourceReference(name);
      commands.set(
        name,
        packaged === null
          ? null
          : includeCommandContent(
              name,
              packagedResolution(packaged, resolveEmbeddedPackagedCommand(packaged))
            )
      );
    }
  }
  return commands;
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let shared = 0;
  for (const id of a) if (b.has(id)) shared++;
  const union = a.size + b.size - shared;
  return union === 0 ? 0 : shared / union;
}

/** Share of node ids a copy must keep with its bundled original to count as `modified`. */
const MODIFIED_MIN_SIMILARITY = 0.5;

/**
 * Which bundled workflow a non-bundled workflow was copied from, if any. The candidate
 * is the bundled workflow with the same name, else the one sharing the most node ids.
 * Only the bundled name and the similarity class are returned.
 */
export function deriveBundledAncestry(
  providers: ProviderRegistry,
  workflow: ResolvedWorkflow
): WorkflowAncestryProperties | undefined {
  const bundled = getBundledSignatures(providers);
  const ids = new Set(flattenNodes(workflow.nodes).map(entry => entry.path));
  let candidate = bundled.find(entry => entry.name === workflow.name);
  let similarity = candidate ? jaccard(ids, candidate.ids) : 0;
  if (!candidate) {
    for (const entry of bundled) {
      const score = jaccard(ids, entry.ids);
      if (score > similarity) [candidate, similarity] = [entry, score];
    }
  }
  if (!candidate) return undefined;
  const signature = signatureOf(workflow);
  if (
    signature.length === candidate.signature.length &&
    signature.every((part, index) => part === candidate.signature[index])
  )
    return { derivedFrom: candidate.name, derivedSimilarity: 'identical' };
  if (similarity >= MODIFIED_MIN_SIMILARITY)
    return { derivedFrom: candidate.name, derivedSimilarity: 'modified' };
  return undefined;
}

/**
 * The shape and bundled ancestry `workflow_invoked` carries. Computed only when telemetry
 * is on, so a disabled install never parses the bundled workflows. Telemetry never fails
 * a run: an error here is logged and the event goes out without these fields.
 */
export function workflowTelemetryShape(
  providers: ProviderRegistry,
  workflow: ResolvedWorkflow,
  source: WorkflowTelemetrySource | undefined
): Pick<WorkflowInvokedProperties, 'shape' | 'ancestry'> {
  if (isTelemetryDisabled()) return {};
  try {
    const ancestry = source === 'bundled' ? undefined : deriveBundledAncestry(providers, workflow);
    return { shape: describeWorkflowShape(workflow), ...(ancestry ? { ancestry } : {}) };
  } catch (error) {
    createLogger('workflow.telemetry-shape').debug(
      { err: error as Error },
      'telemetry.workflow_shape_failed'
    );
    return {};
  }
}
