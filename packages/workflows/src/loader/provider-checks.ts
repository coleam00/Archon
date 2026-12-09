import { missingProviderMessage } from '@archon/provider-contract';
import type { ProviderRegistry } from '@archon/provider-contract';
import type { DagNode, IncludeDirective } from '../schemas';
import { isIncludeDirective } from '../schemas';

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
