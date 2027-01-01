import { listProviders, type ProviderInfo } from '../skills/providers';
import { useEntity, type EntityView } from '../store/cache';
import { K } from '../store/keys';

/**
 * The registered agent providers. Read again on each visit: the server registers a newly installed
 * one when it restarts, and nothing tells an open console that it did.
 */
export function useProviders(): EntityView<ProviderInfo[]> {
  return useEntity(K.providers, listProviders, { revalidateOnSubscribe: true });
}
