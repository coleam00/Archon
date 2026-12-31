import {
  isBinaryReceipt,
  isFolderPackReceipt,
  pluginExecutableFile,
  type PluginReceipt,
} from '@archon/plugin-manifest';
import { scanReceipts, type BrokenReceipt } from '@archon/plugin-manifest/store';
import { stagePackFolder } from '@archon/core/plugins/pack-source';
import { parsePluginRef, resolveSource, type PluginRef } from '@archon/core/plugins/source';
import {
  assertCompatible,
  assertSameKind,
  brokenReceiptNote,
  type PluginEnvironment,
} from '@archon/core/plugins/common';
import { canUpgradeProvider, downloadBinary, installBinaryPlugin } from './plugin-binary';
import { installPack, placeFolderPack, updateFolderPack, withPackStaging } from './plugin-pack';
import { withPluginMutationLock } from './plugin-mutation-lock';

type InstallMode = 'install' | 'update' | 'replace';

/**
 * Why `id` cannot be added over the copy already installed. Only the source it came from can
 * update it: `folder` is the one being added, undefined for a plugin on GitHub.
 */
function alreadyInstalled(id: string, previous: PluginReceipt, folder: string | undefined): string {
  const [from, installed] = isFolderPackReceipt(previous)
    ? [previous.folder.path, `from the folder ${previous.folder.path}`]
    : [undefined, `at ${previous.tag ?? 'the default branch head'} (${previous.commit})`];
  const next =
    from === folder
      ? `Use: archon plugin update ${id}`
      : `To replace it, remove it first: archon plugin remove ${id}`;
  return `${id} is already installed ${installed}. ${next}`;
}

/** Refuse an install that the receipts already on disk rule out for `mode`. */
function assertInstallAllowed(
  id: string,
  mode: InstallMode,
  previous: PluginReceipt | undefined,
  brokenSelf: BrokenReceipt | undefined,
  receipts: readonly PluginReceipt[],
  broken: readonly BrokenReceipt[],
  folder?: string
): void {
  if (mode === 'install' && previous) {
    throw new Error(alreadyInstalled(id, previous, folder));
  }
  if (mode === 'install' && brokenSelf) {
    throw new Error(
      `${id} is installed, but its receipt is broken: ${brokenReceiptNote(brokenSelf)}`
    );
  }
  if (previous || brokenSelf) return;
  if (mode === 'update') {
    throw new Error(`${id} is not installed. Use: archon plugin add ${id}`);
  }
  // Both would be one receipt file on macOS and Windows, whatever kind the plugins are.
  const otherCase = receipts.find(other => other.id.toLowerCase() === id.toLowerCase());
  if (otherCase) {
    throw new Error(
      `${id} and ${otherCase.id} differ only in case. Remove one first: archon plugin remove ${otherCase.id}`
    );
  }
  // A fresh install cannot know which files a broken receipt owns, so it could claim them.
  if (broken.length > 0) {
    throw new Error(
      `Nothing was installed: the files these plugins own are unknown until their receipts are repaired.\n${broken.map(brokenReceiptNote).join('\n')}`
    );
  }
}

interface InstallResult {
  kind: PluginReceipt['manifest']['kind'];
  /** False when it replaced a copy already installed, also one whose receipt is broken. */
  added: boolean;
  /**
   * Whether the plugin was read from GitHub without the operator's sign-in, so its id is
   * public. Never for a pack from a folder, which may exist nowhere else.
   */
  readAnonymously: boolean;
}

/** Install the workflow pack in `folder`, an absolute path. */
export async function addFolderPack(folder: string, env: PluginEnvironment): Promise<void> {
  const { receipts, broken } = await scanReceipts(env.pluginsDir);
  await withPackStaging(env, async staging => {
    const pack = await stagePackFolder(folder, staging);
    const { id, manifest } = pack;
    const previous = receipts.find(receipt => receipt.id === id);
    const brokenSelf = broken.find(entry => entry.id === id);
    assertInstallAllowed(id, 'install', previous, brokenSelf, receipts, broken, folder);
    assertCompatible(id, manifest, env.archonVersion);
    await placeFolderPack(pack, folder, receipts, undefined, env);
  });
}

/** Say what became of the unusable receipt an install replaced. */
function reportReplacedReceipt(
  id: string,
  source: Awaited<ReturnType<typeof resolveSource>>,
  replaced: BrokenReceipt,
  broken: readonly BrokenReceipt[],
  env: PluginEnvironment
): void {
  if (
    source.kind !== 'workflow-pack' &&
    canUpgradeProvider(
      id,
      pluginExecutableFile(source.manifest, env.platform ?? process.platform),
      broken
    )
  ) {
    console.log(
      `  Replaced the older-protocol receipt ${replaced.file} using validated executable ownership.`
    );
    return;
  }
  console.log(
    `  Replaced the ${replaced.unavailableReason ? 'unavailable' : 'unreadable'} receipt ${replaced.file}. File ownership could not be verified; any this install did not overwrite remain under ${env.pluginsDir}.`
  );
}

export async function installPlugin(
  ref: PluginRef,
  mode: InstallMode,
  env: PluginEnvironment,
  expectedCommit?: string
): Promise<InstallResult> {
  const { receipts, broken } = await scanReceipts(env.pluginsDir);
  const previous = receipts.find(receipt => receipt.id === ref.id);
  const brokenSelf = broken.find(entry => entry.id === ref.id);
  assertInstallAllowed(ref.id, mode, previous, brokenSelf, receipts, broken);
  // The receipt decides where an update comes from: the id of a pack from a folder can also be
  // a repository on GitHub, which holds another pack.
  if (previous && isFolderPackReceipt(previous)) {
    if (ref.tag)
      throw new Error(
        `${ref.id} was installed from the folder ${previous.folder.path}, which has no tags. Use: archon plugin update ${ref.id}`
      );
    await updateFolderPack(previous, receipts, env);
    return { kind: previous.manifest.kind, added: false, readAnonymously: false };
  }

  const source = await resolveSource(ref, previous?.manifest.kind, env, expectedCommit);
  if (previous) assertSameKind(ref.id, previous.manifest.kind, source.kind);
  // The kind check above means an existing receipt here is of the source's kind.
  if (source.kind !== 'workflow-pack') {
    const binaryReceipt = previous && isBinaryReceipt(previous) ? previous : undefined;
    await installBinaryPlugin(ref, source, receipts, broken, binaryReceipt, env, () =>
      downloadBinary(ref, source, env)
    );
  } else {
    const packReceipt = previous && !isBinaryReceipt(previous) ? previous : undefined;
    await installPack(ref, source, receipts, packReceipt, env);
  }
  if (brokenSelf) reportReplacedReceipt(ref.id, source, brokenSelf, broken, env);
  return {
    kind: source.kind,
    added: !previous && !brokenSelf,
    readAnonymously: source.readAnonymously,
  };
}

export async function installPinnedPlugin(
  ref: string,
  expectedCommit: string,
  env: PluginEnvironment
): Promise<void> {
  const parsed = parsePluginRef(ref);
  if (!parsed.tag) throw new Error('Image plugins require an explicit release tag');
  await withPluginMutationLock(env.pluginsDir, () =>
    installPlugin(parsed, 'install', env, expectedCommit)
  );
}

export async function replacePlugin(ref: string, env: PluginEnvironment): Promise<InstallResult> {
  return await withPluginMutationLock(env.pluginsDir, () =>
    installPlugin(parsePluginRef(ref), 'replace', env)
  );
}
