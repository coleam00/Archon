/**
 * The agent providers the server has registered, and the credentials each can spend. Both are read
 * again on each visit: the server registers a newly installed provider when it restarts, and
 * nothing tells an open console that it did.
 *
 * Every reader of these keys goes through here, since the cache reads again only when a page's
 * first reader asks for it.
 */
import {
  listProviderKeys,
  listProviders,
  type ProviderInfo,
  type ProviderKeyList,
} from '../skills';
import { useEntity, type EntityView } from '../store/cache';
import { K } from '../store/keys';

const ON_EACH_VISIT = { revalidateOnSubscribe: true };

/** Without the error once a list is known: a restart fails the re-read, and the list still holds. */
export function useProviders(): EntityView<ProviderInfo[]> {
  const view = useEntity(K.providers, listProviders, ON_EACH_VISIT);
  return view.data === undefined ? view : { ...view, error: undefined };
}

/** With the error beside a known list, which can then lack a credential just changed. */
export function useProviderKeys(): EntityView<ProviderKeyList> {
  return useEntity(K.providerConnections, listProviderKeys, ON_EACH_VISIT);
}
