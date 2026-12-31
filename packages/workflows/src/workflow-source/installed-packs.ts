import { readdir, readFile } from 'fs/promises';
import { join } from 'path';
import { z } from 'zod';
import {
  describeIssues,
  isFolderPackReceipt,
  isPackReceipt,
  packRevision,
  PLUGIN_MANIFEST_FILE,
  workflowPackManifestSchema,
  type WorkflowPackManifest,
} from '@archon/plugin-manifest';
import { packTreePath, scanReceipts } from '@archon/plugin-manifest/store';
import type { WorkflowResourceOwner } from '../packaged-workflow';
import { installedPackKey, isPublishedAs, splitInstalledPackKey } from '../pack-key';
import type { WorkflowSource } from '../schemas/workflow';
import { liveFiles } from '../workflow-discovery/files';
import { loosePackFiles } from '../workflow-discovery/pack-layout';
import { loadablePackFolder } from './source-pack';
import { INSTALLED_SCOPE_DIR, type InstalledPacksRoot, type WorkflowSourceRoots } from './roots';

/** The GitHub commit an installed pack came from, as its receipt recorded it. */
export const installedPluginRecordSchema = z.object({
  /** {@link InstalledPack.key}: the pack's directory in a capture. */
  key: z.string(),
  /** `owner/repo[/path]` */
  id: z.string(),
  commit: z.string(),
  tag: z.string().optional(),
});

export type InstalledPluginRecord = z.infer<typeof installedPluginRecordSchema>;

/**
 * A pack that was installed from a folder. The folder's path is left out: runs of the same bytes
 * share one stored capture, so a path in it could be another run's.
 */
export const installedFolderPackRecordSchema = z.object({
  /** {@link InstalledPack.key}: the pack's directory in a capture. */
  key: z.string(),
  /** `<owner>/<name>` */
  id: z.string(),
  /** The Git tree id of the installed files. Not a commit. */
  digest: z.string(),
});

export type InstalledFolderPackRecord = z.infer<typeof installedFolderPackRecordSchema>;

/** One installed workflow pack, read from receipts (live) or from a capture. */
export interface InstalledPack {
  /** The install id's owner: the `owner` of `owner/plugin:entrypoint`. */
  readonly owner: string;
  /** The manifest `name`: the `plugin` of `owner/plugin:entrypoint`. */
  readonly name: string;
  /**
   * `<owner>.<name>`, unique per install because the installer refuses a second pack
   * with the same owner and name. Neither part can contain `.`, so it splits back
   * unambiguously. It is the pack segment of the pack's resource references and the
   * pack's directory in a capture.
   */
  readonly key: string;
  /** The pack root, holding `archon-plugin.json`. */
  readonly dir: string;
  /** Read from the tree itself, so a capture and a live listing agree on entrypoints. */
  readonly manifest: WorkflowPackManifest;
  /** Present for a live pack; a capture's manifest keeps the records of its packs. */
  readonly record?: InstalledPluginRecord | InstalledFolderPackRecord;
}

export { installedPackKey, isPublishedAs, splitInstalledPackKey };

/** The public name of a workflow in an installed pack: `owner/plugin:<name>`. */
export function installedWorkflowName(
  pack: Pick<InstalledPack, 'owner' | 'name'>,
  name: string
): string {
  return `${pack.owner}/${pack.name}:${name}`;
}

async function readPackManifest(dir: string): Promise<WorkflowPackManifest> {
  const file = join(dir, PLUGIN_MANIFEST_FILE);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, 'utf-8'));
  } catch (error) {
    throw new Error(`Cannot read ${file}: ${(error as Error).message}`, { cause: error });
  }
  const parsed = workflowPackManifestSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`Invalid ${file}: ${describeIssues(parsed.error)}`);
  return parsed.data;
}

/** A pack that could not be listed, with the entrypoint it takes down when known. */
export interface InstalledPackListError {
  path: string;
  message: string;
  cause?: unknown;
  workflowName?: string;
}

/**
 * Every installed workflow pack under `roots`. A pack that cannot be read is reported,
 * not thrown: one broken install must not take the rest of the catalog down with it.
 */
export async function listInstalledPacks(
  root: InstalledPacksRoot
): Promise<{ packs: InstalledPack[]; errors: InstalledPackListError[] }> {
  return root.kind === 'receipts'
    ? listReceiptPacks(root.pluginsDir)
    : listCapturedPacks(root.captureRoot);
}

async function listReceiptPacks(
  pluginsDir: string
): Promise<{ packs: InstalledPack[]; errors: InstalledPackListError[] }> {
  const packs: InstalledPack[] = [];
  const errors: InstalledPackListError[] = [];
  let scan: Awaited<ReturnType<typeof scanReceipts>>;
  try {
    scan = await scanReceipts(pluginsDir);
  } catch (error) {
    errors.push({ path: pluginsDir, message: (error as Error).message, cause: error });
    return { packs, errors };
  }
  errors.push(
    ...scan.broken
      .filter(entry => !entry.unavailableReason)
      .map(entry => ({
        path: entry.file,
        message: entry.message,
        cause: entry.cause,
      }))
  );
  for (const receipt of scan.receipts) {
    if (!isPackReceipt(receipt)) continue;
    const owner = receipt.id.split('/')[0];
    const dir = packTreePath(pluginsDir, receipt.id, packRevision(receipt));
    try {
      const manifest = await readPackManifest(dir);
      const key = installedPackKey(owner, manifest.name);
      packs.push({
        owner,
        name: manifest.name,
        key,
        dir,
        manifest,
        record: isFolderPackReceipt(receipt)
          ? { key, id: receipt.id, digest: receipt.folder.digest }
          : {
              key,
              id: receipt.id,
              commit: receipt.commit,
              ...(receipt.tag !== undefined ? { tag: receipt.tag } : {}),
            },
      });
    } catch (error) {
      for (const entry of Object.keys(receipt.manifest.entrypoints)) {
        errors.push({
          path: dir,
          workflowName: installedWorkflowName({ owner, name: receipt.manifest.name }, entry),
          message: (error as Error).message,
          cause: error,
        });
      }
    }
  }
  return { packs, errors };
}

async function listCapturedPacks(
  captureRoot: string
): Promise<{ packs: InstalledPack[]; errors: InstalledPackListError[] }> {
  const packs: InstalledPack[] = [];
  const errors: InstalledPackListError[] = [];
  const installedDir = join(captureRoot, INSTALLED_SCOPE_DIR);
  let keys: string[];
  try {
    keys = await readdir(installedDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { packs, errors };
    throw error;
  }
  for (const key of keys.sort()) {
    const dir = join(installedDir, key);
    const split = splitInstalledPackKey(key);
    try {
      const manifest = await readPackManifest(dir);
      if (split === null || split.name !== manifest.name) {
        throw new Error(`Captured pack ${key} does not match its manifest name ${manifest.name}`);
      }
      packs.push({ owner: split.owner, name: manifest.name, key, dir, manifest });
    } catch (error) {
      errors.push({ path: dir, message: (error as Error).message, cause: error });
    }
  }
  return { packs, errors };
}

/**
 * The directory of one packaged workflow (`<pack>/[<group>/]<workflow>/`) under `roots`, or null
 * when its scope has no source here. Command, script and validation lookups all map a
 * resource owner to disk through this, so a new scope is added in one place.
 */
export async function packagedWorkflowDirectory(
  roots: WorkflowSourceRoots,
  owner: WorkflowResourceOwner
): Promise<string | null> {
  const packDir = await packDirectory(roots, { source: owner.source, key: owner.pack });
  return packDir === null ? null : join(packDir, owner.workflow);
}

/**
 * The directory of one pack under `roots`, or null when its scope has no source here.
 * `key` is the pack's folder name in a project, home or bundled scope, and the installed
 * pack's key (`<owner>.<name>`) in the installed scope.
 */
export async function packDirectory(
  roots: WorkflowSourceRoots,
  pack: { source: WorkflowSource; key: string }
): Promise<string | null> {
  switch (pack.source) {
    case 'project': {
      if (roots.project === null) return null;
      // A source that is the pack's own folder holds it at its root, live or captured.
      const sourcePack = await loadablePackFolder(roots.project);
      if (sourcePack?.name === pack.key) return sourcePack.dir;
      return join(roots.project, '.archon', 'workflows', pack.key);
    }
    case 'global':
      return join(roots.globalWorkflows, pack.key);
    case 'bundled':
      return join(roots.bundledWorkflows, pack.key);
    case 'installed': {
      const { packs, errors } = await listInstalledPacks(roots.installed);
      if (roots.installed.kind === 'captured') {
        const packPath = join(roots.installed.captureRoot, INSTALLED_SCOPE_DIR, pack.key);
        const failure = errors.find(error => error.path === packPath);
        if (failure) throw failure.cause ?? new Error(failure.message);
      }
      return packs.find(p => p.key === pack.key)?.dir ?? null;
    }
  }
}

/**
 * A line for each workflow file lying directly in the folder of the pack `packKey` names, in
 * the project and the Archon home (`loosePackFiles`): why a workflow the author wrote is not
 * the pack's.
 */
export async function looseFilesOfPack(
  roots: WorkflowSourceRoots,
  packKey: string
): Promise<string[]> {
  const lines = new Set<string>();
  for (const source of ['project', 'global'] as const) {
    const dir = await packDirectory(roots, { source, key: packKey });
    if (dir === null) continue;
    for (const { message, hint } of await loosePackFiles(liveFiles, dir, packKey))
      lines.add(`${message} ${hint}`);
  }
  return [...lines];
}
