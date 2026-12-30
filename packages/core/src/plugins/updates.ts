/**
 * What `archon plugin update <id>` would install for each installed plugin, for
 * `archon plugin list --updates` and the console. It resolves through `resolveSource`, the installer's own
 * lookup, so the answer is current, covers plugins no catalog lists, and cannot disagree
 * with the update it describes. Nothing is downloaded from GitHub, so the checks an install
 * makes on the downloaded files, such as who owns an executable, still happen in `update`.
 * A pack from a folder is staged in a temporary directory with all of the update's checks.
 */
import { executableName } from '@archon/forge/discovery';
import { sourceForgePlugins } from '@archon/forge/host-plugins';
import { isReleaseBinary, resolveInstallKind } from '@archon/paths/install-kind';
import {
  type FolderPackReceipt,
  isFolderPackReceipt,
  type PluginReceipt,
} from '@archon/plugin-manifest';
import type { ReceiptScan } from '@archon/plugin-manifest/store';
import { assertCompatible, assertSameKind, type PluginEnvironment } from './common';
import { inTemporaryDirectory, stageFolderUpdate } from './pack-source';
import { parsePluginRef, resolveSource } from './source';
import { pluginsToUpdate } from './first-party';

/** `tag` is absent when the update would install a workflow pack's default branch head. */
export interface CommitTarget {
  tag?: string;
  commit: string;
}

/** `folder` is the path a pack was installed from, which an update reads again. */
type UpdateTarget = CommitTarget | { folder: string };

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

async function folderUpdate(
  receipt: FolderPackReceipt,
  env: PluginEnvironment
): Promise<PluginUpdate> {
  const { path: folder, digest } = receipt.folder;
  try {
    const staged = await inTemporaryDirectory(staging =>
      stageFolderUpdate(receipt, staging, env.archonVersion)
    );
    return staged.digest === digest ? { state: 'current' } : { state: 'available', folder };
  } catch (error) {
    return { state: 'blocked', folder, reason: (error as Error).message };
  }
}

async function updateOf(receipt: PluginReceipt, env: PluginEnvironment): Promise<PluginUpdate> {
  if (isFolderPackReceipt(receipt)) return folderUpdate(receipt, env);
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
