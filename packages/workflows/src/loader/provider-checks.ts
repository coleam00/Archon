import { missingProviderMessage } from '@archon/provider-contract';
import type { ProviderRegistry } from '@archon/provider-contract';
import type { DagNode, IncludeDirective } from '../schemas';
import { isIncludeDirective, isLoopGroupNode, isNodeContextResume } from '../schemas';
import { parseWholeInputsRef } from '../output-ref';
import { resumeSubject } from './session-inputs';

// Provider identity is validated at load time, both at the workflow level and per node.
// Model strings are NOT validated — they pass through to the SDK at run time, which is the
// source of truth for what model names exist (vendor SDKs ship new models faster than
// Archon can update).

/** The error for the first provider the registry does not know, workflow level first. */
export function unknownProviderError(
  provider: string | undefined,
  dagNodes: readonly (DagNode | IncludeDirective)[],
  providers: ProviderRegistry
): string | null {
  if (provider && !providers.get(provider)) {
    return missingProviderMessage(providers, provider);
  }
  for (const node of dagNodes) {
    if (isIncludeDirective(node)) continue;
    if (node.provider !== undefined && !providers.get(node.provider)) {
      return `Node '${node.id}': ${missingProviderMessage(providers, node.provider)}`;
    }
  }
  return null;
}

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
 * The error for the first `context.resume` whose source runs on a different known provider,
 * or whose known provider cannot fork a session.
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
  // Standalone validation has no session pair for a block input.
  if (parseWholeInputsRef(node.context.resume) !== undefined) return null;
  // An include is not in `sources`: its returned node's provider is the included
  // workflow's to set, so only the consumer's own provider is known here.
  const sourceEntry = sources.get(node.context.resume);
  const sourceProvider = sourceEntry?.provider;
  if (
    sourceEntry !== undefined &&
    consumerProvider !== undefined &&
    sourceProvider !== undefined &&
    consumerProvider !== sourceProvider
  ) {
    return `${resumeSubject(node)} source '${sourceEntry.node.id}' uses provider '${sourceProvider}', but the consumer uses '${consumerProvider}'`;
  }

  const knownProvider = consumerProvider ?? sourceProvider;
  const knownDescriptor = knownProvider === undefined ? undefined : providers.get(knownProvider);
  if (knownDescriptor) {
    const caps = knownDescriptor.capabilities;
    if (!caps.sessionResume || caps.sessionFork !== true) {
      const source = sourceEntry === undefined ? '' : ` source '${sourceEntry.node.id}'`;
      return `${resumeSubject(node)}${source} requires immutable session forks, but provider '${knownProvider}' does not support sessionFork`;
    }
  }
  return null;
}
