/**
 * The checkout a claim or resume names, resolved before the store takes its lock: the path the run
 * records and the spellings older records hold for the same directory (`CheckoutPath`). A record
 * written through a symbolic link, by an older binary or before records were canonical, still
 * meets a start by the real path, and the other way round.
 */
import { canonicalPath } from '@archon/paths/canonical-path';
import type { CheckoutPath } from './checkout-keys';
import type { ICheckoutPathStore, StoredCheckoutPath } from './store/checkout-claim';

/**
 * The directory `cwd` names: the path a claimed or resumed run records there, and every live
 * checkout path `store` holds that names the same directory, plus the path the run itself recorded
 * when it names it too (a failed run is not live, so the store does not list it).
 *
 * The recorded path is the canonical form, unless an active worktree record already names the
 * directory: then the run takes that record's spelling. Worktree removal, the lease and the
 * worktree's user list join a run to its record by the path text, so a run spelled apart from its
 * record would be invisible to them. An old record written through a link keeps producing
 * link-spelled runs until it is gone; every other meeting point compares the whole spelling set.
 *
 * A stored path whose form cannot be known (a link loop, an unreadable parent) is never counted as
 * another spelling: it matches only by its own text. A removed directory keeps its form under its
 * real parent (`canonicalPath`). A record written after this read and before the lock is not seen
 * by that one decision.
 */
export async function resolveCheckoutPath(
  store: ICheckoutPathStore,
  cwd: string,
  recorded: string | null = null
): Promise<CheckoutPath> {
  const canonical = await canonicalPath(cwd);
  const stored = await store.listCheckoutPaths();
  if (recorded !== null) stored.push({ path: recorded, worktree: false });
  const sameDirectory = await Promise.all(
    stored.map(async entry =>
      entry.path === canonical ||
      (await canonicalPath(entry.path).catch(() => undefined)) === canonical
        ? entry
        : undefined
    )
  );
  const found = sameDirectory.filter((entry): entry is StoredCheckoutPath => entry !== undefined);
  const worktree =
    found.find(entry => entry.worktree && entry.path === cwd) ??
    found.find(entry => entry.worktree);
  const path = worktree?.path ?? canonical;
  return { path, spellings: [...new Set([path, canonical, ...found.map(entry => entry.path)])] };
}
