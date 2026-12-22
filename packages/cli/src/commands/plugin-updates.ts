/**
 * What `archon plugin update <id>` would install for each installed plugin, for
 * `archon plugin list --updates`. It resolves through `resolveSource`, the installer's own
 * lookup, so the answer is current, covers plugins no catalog lists, and cannot disagree
 * with the update it describes. Nothing is downloaded or written, so the checks an install
 * makes on the downloaded files, such as who owns an executable, still happen in `update`.
 */
import type { PluginReceipt } from '@archon/plugin-manifest';
import type { ReceiptScan } from '@archon/plugin-manifest/store';
import { assertCompatible, type PluginEnvironment } from './plugin-common';
import { parsePluginRef, resolveSource } from './plugin-source';
import { pluginsToUpdate } from './update-plugins';

/** `tag` is absent when the update would install a workflow pack's default branch head. */
interface UpdateTarget {
  tag?: string;
  commit: string;
}

export type PluginUpdate =
  /** Already at the version `update` resolves to, and this Archon accepts it. */
  | { state: 'current' }
  /** The update would install this. It can be older than a version installed by tag. */
  | ({ state: 'available' } & UpdateTarget)
  /** `update` would refuse this target, which can be the installed version itself. */
  | ({ state: 'blocked'; reason: string } & UpdateTarget)
  /** A workflow pack installed at a tag the operator chose. */
  | { state: 'pinned' }
  /** Its version follows Archon's own, so it moves with `archon update`. */
  | { state: 'follows-archon' }
  | { state: 'unknown'; reason: string };

async function updateOf(receipt: PluginReceipt, env: PluginEnvironment): Promise<PluginUpdate> {
  const { kind } = receipt.manifest;
  if (kind === 'workflow-pack' && receipt.tag !== undefined) return { state: 'pinned' };
  try {
    const source = await resolveSource(parsePluginRef(receipt.id), kind, env);
    const target = {
      ...(source.tag !== undefined ? { tag: source.tag } : {}),
      commit: source.commit,
    };
    if (source.kind !== kind)
      return { state: 'blocked', ...target, reason: `it is now a ${source.kind} plugin` };
    try {
      assertCompatible(receipt.id, source.manifest, env.archonVersion);
    } catch (error) {
      return { state: 'blocked', ...target, reason: (error as Error).message };
    }
    if (source.commit === receipt.commit && source.tag === receipt.tag) return { state: 'current' };
    return { state: 'available', ...target };
  } catch (error) {
    // One unreachable repository must not hide the other plugins' answers.
    return { state: 'unknown', reason: (error as Error).message };
  }
}

/** The update of every readable receipt, by plugin id. */
export async function pluginUpdates(
  scan: ReceiptScan,
  env: PluginEnvironment
): Promise<Map<string, PluginUpdate>> {
  const independent = new Set(pluginsToUpdate(scan).untouched);
  return new Map(
    await Promise.all(
      scan.receipts.map(
        async receipt =>
          [
            receipt.id,
            independent.has(receipt.id)
              ? await updateOf(receipt, env)
              : ({ state: 'follows-archon' } as const),
          ] as const
      )
    )
  );
}

/** The last column of `archon plugin list --updates`. */
export function updateLabel(update: PluginUpdate): string {
  switch (update.state) {
    case 'current':
      return 'up to date';
    case 'pinned':
      return 'pinned';
    case 'follows-archon':
      return 'updates with Archon';
    case 'available':
      return `update installs ${targetLabel(update)}`;
    case 'blocked':
      return `update to ${targetLabel(update)} refused: ${update.reason}`;
    case 'unknown':
      return `update unknown: ${update.reason}`;
  }
}

function targetLabel({ tag, commit }: UpdateTarget): string {
  return tag ?? commit.slice(0, 12);
}
