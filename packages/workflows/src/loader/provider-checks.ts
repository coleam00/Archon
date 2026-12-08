import type { ProviderRegistry } from '@archon/provider-contract';
import type { DagNode, IncludeDirective } from '../schemas';
import { isIncludeDirective, isLoopGroupNode, isNodeContextResume } from '../schemas';

// Load-time `context.resume` provider checks. Whether a provider is installed is not decided
// here: the validator warns and run preflight refuses, both through the provider walk in
// dag/capability-preflight.ts, so a workflow can be saved before its provider is installed.

interface SessionNode {
  node: DagNode;
  provider: string | undefined;
}

interface SessionConsumer {
  consumer: SessionNode;
  sources: ReadonlyMap<string, SessionNode>;
}

/** Record every `context.resume` consumer with the nodes in scope for it, loop_group bodies included. */
function collectSessionNodes(
  nodes: readonly (DagNode | IncludeDirective)[],
  inheritedProvider: string | undefined,
  sessionConsumers: SessionConsumer[],
  enclosing = new Map<string, SessionNode>()
): void {
  const scope = new Map(enclosing);
  for (const node of nodes) {
    if (!isIncludeDirective(node))
      scope.set(node.id, { node, provider: node.provider ?? inheritedProvider });
  }
  for (const node of nodes) {
    if (isIncludeDirective(node)) continue;
    const consumer = scope.get(node.id);
    if (consumer === undefined) continue;
    if (isNodeContextResume(node.context)) sessionConsumers.push({ consumer, sources: scope });
    if (isLoopGroupNode(node))
      collectSessionNodes(node.loop_group.nodes, consumer.provider, sessionConsumers, scope);
  }
}

/**
 * The error for the first `context.resume` whose source runs on a different installed
 * provider, or whose installed provider cannot fork a session.
 */
export function sessionResumeProviderError(
  dagNodes: readonly (DagNode | IncludeDirective)[],
  provider: string | undefined,
  providers: ProviderRegistry
): string | null {
  const sessionConsumers: SessionConsumer[] = [];
  collectSessionNodes(dagNodes, provider, sessionConsumers);
  for (const { consumer, sources } of sessionConsumers) {
    const error = sessionConsumerError(consumer, sources, providers);
    if (error !== null) return error;
  }
  return null;
}

function sessionConsumerError(
  { node, provider: consumerProvider }: SessionNode,
  sources: ReadonlyMap<string, SessionNode>,
  providers: ProviderRegistry
): string | null {
  if (!isNodeContextResume(node.context)) return null;
  // An include is not in `sources`: its returned node's provider is the included
  // workflow's to set, so only the consumer's own provider is known here.
  const sourceEntry = sources.get(node.context.resume);
  const sourceProvider = sourceEntry?.provider;
  // Only installed providers are compared: an uninstalled one is the validator's warning
  // and the run's refusal, as it is when a tier or alias names it.
  if (
    sourceEntry !== undefined &&
    consumerProvider !== undefined &&
    sourceProvider !== undefined &&
    consumerProvider !== sourceProvider &&
    providers.get(consumerProvider) !== undefined &&
    providers.get(sourceProvider) !== undefined
  ) {
    return `Node '${node.id}' context.resume source '${sourceEntry.node.id}' uses provider '${sourceProvider}', but the consumer uses '${consumerProvider}'`;
  }

  const knownProvider = consumerProvider ?? sourceProvider;
  const knownDescriptor = knownProvider === undefined ? undefined : providers.get(knownProvider);
  if (knownDescriptor) {
    const caps = knownDescriptor.capabilities;
    if (!caps.sessionResume || caps.sessionFork !== true) {
      return `Node '${node.id}' context.resume requires immutable session forks, but provider '${knownProvider}' does not support sessionFork`;
    }
  }
  return null;
}
