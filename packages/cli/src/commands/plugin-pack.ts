/**
 * Install a `workflow-pack` plugin, from GitHub or from a folder on this machine. Either way the
 * pack is staged and checked (`@archon/core/plugins/pack-source`), and the staged tree becomes one
 * installed tree that workflow discovery reads.
 */
import { mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { replaceFileAsync } from '@archon/paths/replace-file';
import {
  type FolderPackReceipt,
  isFolderPackReceipt,
  type PackFolder,
  packRevision,
  pluginReceiptSchema,
  type PluginReceipt,
  type WorkflowPackReceipt,
  type WorkflowPackManifest,
} from '@archon/plugin-manifest';
import { packTreePath, receiptPath } from '@archon/plugin-manifest/store';
import {
  fetchPack,
  stageFolderUpdate,
  stagePackTree,
  type StagedFolderPack,
} from '@archon/core/plugins/pack-source';
import type { PluginRef, resolveSource } from '@archon/core/plugins/source';
import { assertCompatible, stagingName, type PluginEnvironment } from '@archon/core/plugins/common';

/** Where an installed pack came from, as its receipt records it. */
type PackOrigin = { commit: string; tag?: string } | { folder: PackFolder };

/** A folder's files, named by their digest. Never shown as a commit. */
export const filesLabel = (digest: string): string => `files ${digest.slice(0, 12)}`;

function describeOrigin(origin: PackOrigin): string {
  return 'folder' in origin
    ? `folder ${origin.folder.path} (${filesLabel(origin.folder.digest)})`
    : `${origin.tag ?? 'default branch'} (commit ${origin.commit})`;
}

/** A checked pack, staged on the plugins directory's own filesystem. */
interface StagedPack {
  id: string;
  owner: string;
  manifest: WorkflowPackManifest;
  tree: string;
  origin: PackOrigin;
}

/** `install` with a staging folder in the plugins directory, so its tree can be renamed into place. */
export async function withPackStaging(
  env: PluginEnvironment,
  install: (staging: string) => Promise<void>
): Promise<void> {
  const staging = join(env.pluginsDir, stagingName('pack'));
  await mkdir(staging, { recursive: true });
  try {
    await install(staging);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/**
 * `owner/plugin:entrypoint` is the public identity, so one owner cannot have two installed
 * packs with the same name. GitHub owners are case-insensitive. Two ids that differ only in
 * case would share one receipt file on macOS and Windows, whatever the plugins are.
 */
function assertNoClash(
  id: string,
  owner: string,
  name: string,
  receipts: readonly PluginReceipt[]
): void {
  for (const other of receipts) {
    if (other.id === id) continue;
    if (
      other.manifest.kind === 'workflow-pack' &&
      other.manifest.name === name &&
      other.id.split('/')[0].toLowerCase() === owner.toLowerCase()
    )
      throw new Error(
        `${id} and ${other.id} are both workflow packs named ${owner}/${name}. Remove one first: archon plugin remove ${other.id}`
      );
    if (other.id.toLowerCase() === id.toLowerCase())
      throw new Error(
        `${id} and ${other.id} differ only in case. Remove one first: archon plugin remove ${other.id}`
      );
  }
}

async function writeReceipt(
  env: PluginEnvironment,
  id: string,
  manifest: WorkflowPackManifest,
  origin: PackOrigin
): Promise<void> {
  const file = receiptPath(env.pluginsDir, id);
  const receipt = pluginReceiptSchema.parse({
    schemaVersion: 1,
    id,
    manifest,
    ...origin,
    installedAt: new Date().toISOString(),
  } satisfies PluginReceipt);
  await mkdir(dirname(file), { recursive: true });
  await replaceFileAsync(file, `${JSON.stringify(receipt, null, 2)}\n`);
}

/** Move a staged tree into place, record it, and delete the tree it replaces. */
async function placePack(
  { id, manifest, tree: stagedTree, origin }: StagedPack,
  previous: WorkflowPackReceipt | undefined,
  env: PluginEnvironment
): Promise<void> {
  const revision = 'folder' in origin ? origin.folder.digest : origin.commit;
  const tree = packTreePath(env.pluginsDir, id, revision);
  await mkdir(dirname(tree), { recursive: true });
  // No receipt points at this revision (the caller settled that case), so a tree
  // here is left over from an interrupted install and nothing reads it.
  await rm(tree, { recursive: true, force: true });
  await rename(stagedTree, tree);
  // The receipt is written last, so a reader sees either the old complete tree or
  // the new one, never a receipt pointing at a partial tree. If it cannot be written,
  // the new tree has no owner; no receipt points at this revision, so removing it leaves
  // the previous install exactly as it was.
  try {
    await writeReceipt(env, id, manifest, origin);
  } catch (error) {
    await rm(tree, { recursive: true, force: true });
    throw error;
  }
  // Runs already started are unaffected: capture copied the bytes they run.
  if (previous) {
    await rm(packTreePath(env.pluginsDir, id, packRevision(previous)), {
      recursive: true,
      force: true,
    });
  }
}

function reportPlaced(
  { id, owner, manifest, origin }: StagedPack,
  previous: WorkflowPackReceipt | undefined,
  { from, about }: { from: string; about: string }
): void {
  console.log(
    previous
      ? `Updated ${id}: ${describeOrigin(previous)} -> ${describeOrigin(origin)}`
      : `Installed ${id} from ${from}${describeOrigin(origin)}`
  );
  for (const name of Object.keys(manifest.entrypoints)) {
    console.log(`  ${owner}/${manifest.name}:${name}`);
  }
  console.log(`  ${about}`);
  // Install writes nothing into a project; the operator adds the skill with a command.
  if (manifest.skill) {
    console.log(
      `  Ships the agent skill ${manifest.skill.name}. Add it to a project: archon skill add --pack ${id}`
    );
  }
}

export async function installPack(
  ref: PluginRef,
  source: Extract<Awaited<ReturnType<typeof resolveSource>>, { kind: 'workflow-pack' }>,
  receipts: PluginReceipt[],
  previous: WorkflowPackReceipt | undefined,
  env: PluginEnvironment
): Promise<void> {
  const { tag } = source;

  // The installed commit again: its tree already holds these bytes. Settled without a
  // fetch, and without replacing the tree, which would briefly leave the receipt
  // pointing at no tree. Only a different tag label changes, in the receipt.
  // The range is still checked, so an update that installs nothing tells the operator
  // the pack is outside this Archon's range, as a forge update does.
  const settleSameCommit = async (
    commit: string,
    manifest: WorkflowPackManifest
  ): Promise<boolean> => {
    if (!previous || isFolderPackReceipt(previous) || previous.commit !== commit) return false;
    assertCompatible(`${ref.id}@${tag ?? commit}`, manifest, env.archonVersion);
    if (previous.tag === tag) {
      console.log(`${ref.id} is already at ${tag ?? 'the default branch head'} (commit ${commit})`);
      return true;
    }
    await writeReceipt(env, previous.id, previous.manifest, { ...(tag ? { tag } : {}), commit });
    console.log(
      `Updated ${ref.id}: ${previous.tag ?? 'default branch'} -> ${tag ?? 'default branch'} (commit ${commit}); files unchanged`
    );
    return true;
  };
  if (await settleSameCommit(source.commit, source.manifest)) return;

  await withPackStaging(env, async staging => {
    const pack = await fetchPack(ref, tag, staging, env);
    const { commit, manifest } = pack;
    assertCompatible(`${ref.id}@${tag ?? commit}`, manifest, env.archonVersion);
    assertNoClash(ref.id, ref.owner, manifest.name, receipts);
    // The fetched commit is the one installed. If the ref moved back to the installed
    // commit between `ls-remote` and the fetch, the same rule applies.
    if (await settleSameCommit(commit, manifest)) return;
    const staged = {
      id: ref.id,
      owner: ref.owner,
      manifest,
      tree: await stagePackTree(ref.id, pack, staging),
      origin: { ...(tag ? { tag } : {}), commit },
    };
    await placePack(staged, previous, env);
    reportPlaced(staged, previous, {
      from: `github.com/${ref.owner}/${ref.repo} `,
      about: `These workflows and their scripts were published by ${ref.owner}.`,
    });
  });
}

/** Install a pack staged from the folder at `path`. */
export async function placeFolderPack(
  pack: StagedFolderPack,
  path: string,
  receipts: readonly PluginReceipt[],
  previous: FolderPackReceipt | undefined,
  env: PluginEnvironment
): Promise<void> {
  assertNoClash(pack.id, pack.owner, pack.manifest.name, receipts);
  const staged = { ...pack, origin: { folder: { path, digest: pack.digest } } };
  await placePack(staged, previous, env);
  reportPlaced(staged, previous, {
    from: '',
    about: `The workflows keep these names when ${pack.owner} publishes the pack on GitHub. Its id is then its GitHub location, owner/repo[/path].`,
  });
}

/** Install what the folder of an installed pack holds now. */
export async function updateFolderPack(
  previous: FolderPackReceipt,
  receipts: readonly PluginReceipt[],
  env: PluginEnvironment
): Promise<void> {
  const { path, digest } = previous.folder;
  await withPackStaging(env, async staging => {
    const pack = await stageFolderUpdate(previous, staging, env.archonVersion);
    if (pack.digest === digest) {
      console.log(`${previous.id} is current: the files in ${path} are the installed ones`);
      return;
    }
    await placeFolderPack(pack, path, receipts, previous, env);
  });
}
