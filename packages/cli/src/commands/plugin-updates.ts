/**
 * What `archon plugin update <id>` would install for each installed plugin, for
 * `archon plugin list --updates`. It resolves through `resolveSource`, the installer's own
 * lookup, so the answer is current, covers plugins no catalog lists, and cannot disagree
 * with the update it describes. Nothing is downloaded or written, so the checks an install
 * makes on the downloaded files, such as who owns an executable, still happen in `update`.
 */
import { executableName } from '@archon/forge/discovery';
import { sourceForgePlugins } from '@archon/forge/host-plugins';
import { isReleaseBinary, resolveInstallKind } from '@archon/paths/install-kind';
import type { PluginReceipt } from '@archon/plugin-manifest';
import type { ReceiptScan } from '@archon/plugin-manifest/store';
import { assertCompatible, assertSameKind, type PluginEnvironment } from './plugin-common';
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
  /** `archon update` moves it with Archon. Only release binaries do that. */
  | { state: 'follows-archon' }
  /** A source checkout or Docker runs this plugin from its own source and skips the install. */
  | { state: 'runs-from-source' }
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
    try {
      assertSameKind(receipt.id, kind, source.kind);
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

/** The name discovery knows a forge executable by, which is how it skips one run from source. */
function forgeName(executable: string): string | undefined {
  // A manifest names the executable without `.exe`, which discovery asks for on Windows only.
  const entry = executableName(executable, 'linux');
  return entry.kind === 'plugin' ? entry.name : undefined;
}

/**
 * The receipts this install does not leave to `archon plugin update`, with why. A release
 * binary moves first-party plugins itself. Any other install moves none, and runs the
 * maintained providers and the GitHub forge from source whatever is installed.
 */
function exemptions(scan: ReceiptScan, env: PluginEnvironment): Map<string, PluginUpdate> {
  const { plugins, untouched } = pluginsToUpdate(scan);
  const exempt = scan.receipts.filter(({ id }) => !untouched.includes(id));
  if (isReleaseBinary(env.installKind ?? resolveInstallKind()))
    return new Map(exempt.map(({ id }) => [id, { state: 'follows-archon' }]));
  const sourceForges = new Set<string | undefined>(
    sourceForgePlugins(false).map(({ name }) => name)
  );
  return new Map(
    exempt
      .filter(
        ({ id, manifest }) =>
          // What is left once the other first-party plugins are out: the maintained providers.
          !plugins.includes(id) ||
          (manifest.kind === 'forge' && sourceForges.has(forgeName(manifest.executable)))
      )
      .map(({ id }) => [id, { state: 'runs-from-source' }])
  );
}

/** The update of every readable receipt, by plugin id. */
export async function pluginUpdates(
  scan: ReceiptScan,
  env: PluginEnvironment
): Promise<Map<string, PluginUpdate>> {
  const exempt = exemptions(scan, env);
  return new Map(
    await Promise.all(
      scan.receipts.map(
        async receipt =>
          [receipt.id, exempt.get(receipt.id) ?? (await updateOf(receipt, env))] as const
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
    case 'runs-from-source':
      return 'not used: this Archon runs it from source';
    case 'available':
      return `update installs ${targetLabel(update)}`;
    case 'blocked':
      return `update to ${targetLabel(update)} refused: ${update.reason}`;
    case 'unknown':
      // A failed git command's reason spans lines; `--json` carries all of it.
      return `update unknown: ${update.reason.split('\n', 1)[0]}`;
  }
}

function targetLabel({ tag, commit }: UpdateTarget): string {
  return tag ?? commit.slice(0, 12);
}
