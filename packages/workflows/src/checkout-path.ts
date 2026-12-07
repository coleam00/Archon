/**
 * The checkout a claim or resume names, resolved before the store takes its lock: the
 * directory's canonical form, which every new record holds, and the spellings older records
 * hold for it (`CheckoutPath`). A record written through a symbolic link, by an older binary or
 * before records were canonical, still meets a start by the real path, and the other way round.
 */
import { canonicalPath } from '@archon/paths/canonical-path';
import type { CheckoutPath } from './checkout-keys';
import type { ICheckoutPathStore } from './store/checkout-claim';

/**
 * `cwd` in canonical form, with every live checkout path `store` holds that names the same
 * directory, and the path the claimed or resumed run recorded when it names it too (a failed
 * run is not live, so the store does not list it). A stored path whose form cannot be known (a link loop, an unreadable parent) is
 * never counted as another spelling: it matches only by its own text. A removed directory
 * keeps its form under its real parent (`canonicalPath`). A record written after this read and
 * before the lock is not seen by that one decision.
 */
export async function resolveCheckoutPath(
  store: ICheckoutPathStore,
  cwd: string,
  recorded: string | null = null
): Promise<CheckoutPath> {
  const path = await canonicalPath(cwd);
  const stored = new Set(await store.listCheckoutPaths());
  if (recorded !== null) stored.add(recorded);
  const others = await Promise.all(
    [...stored]
      .filter(spelling => spelling !== path)
      .map(async spelling =>
        (await canonicalPath(spelling).catch(() => undefined)) === path ? spelling : undefined
      )
  );
  return {
    path,
    spellings: [path, ...others.filter((spelling): spelling is string => spelling !== undefined)],
  };
}
