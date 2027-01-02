import { createHash } from 'crypto';
import { readdir, readFile, stat, writeFile } from 'fs/promises';
import { join, sep } from 'path';
import { z } from 'zod';
import {
  installedFolderPackRecordSchema,
  installedPluginRecordSchema,
} from '../schemas/installed-pack-record';
import { workflowSourceConfigSchema } from '../schemas/workflow-run';
import { WorkflowSourceIntegrityError, isSystemError, sourceReadError } from './integrity';
import {
  BUNDLED_SCOPE_DIR,
  GLOBAL_SCOPE_DIR,
  INSTALLED_SCOPE_DIR,
  PROJECT_SCOPE_DIR,
  type WorkflowSourceAnchor,
} from './roots';

export const MANIFEST_FILE = 'manifest.json';

/**
 * What a capture records about itself.
 *
 * `digest` is the reason this file exists. A directory that merely EXISTS proves nothing
 * about the bytes inside it: a partial restore, an interrupted sync, or an edit under the
 * artifacts tree would all pass an existence check while changing what the run executes.
 * Recomputing the digest on load is what makes the capture authoritative rather than
 * merely present.
 *
 * `engine_version` names the Archon that first stored these bytes, and is read by nothing. Runs
 * that share a stored capture share it too, so which Archon ran a run is on the run itself
 * (`archon_builds`). It is still written because older versions refuse a manifest without it.
 *
 * A capture is never written after it is taken: runs that captured the same bytes share
 * one stored copy (see {@link entryKey}), so a write into one would change them all. The
 * store enforces this by sealing each entry read-only when it publishes it (`store.ts`).
 */
const manifestFields = {
  engine_version: z.string(),
  origin: z.string(),
  captured_at: z.string(),
  digest: z.string(),
  file_count: z.number(),
  byte_count: z.number(),
  scopes: z.array(
    z.enum([PROJECT_SCOPE_DIR, GLOBAL_SCOPE_DIR, BUNDLED_SCOPE_DIR, INSTALLED_SCOPE_DIR])
  ),
  source_config: workflowSourceConfigSchema,
  /**
   * Written only by older builds, which stamped the selected workflow onto the capture after
   * discovery. Kept so their manifests still parse; the run row owns the workflow name.
   */
  workflow_name: z.string().optional(),
  /**
   * Entrypoint names of installed packs that could not be read at capture. The packs are
   * left out, so only workflows that name them fail; discovery still reserves the names
   * so a same-named project or global workflow cannot stand in for them.
   */
  unavailable_installed_workflows: z.array(z.string()).optional(),
  /**
   * A pack's command and schema files the capture left out because the pack lookup refuses
   * them (`pack-files.ts`): a symlink out of the pack, a dangling link, a file it cannot
   * read. Each `path` is capture-relative with `/`. The captured pack reports each one with
   * its `error`, as the live pack did, so a broken own command never reads as absent and
   * falls back to the shared one, and the capture never holds bytes from outside a pack.
   *
   * Written only when a capture left a file out. An older Archon drops the field when it
   * parses the manifest, so it computes a different `entryKey` for such a capture and
   * refuses to resume a run stored with one; a capture that left nothing out keeps the key
   * every version computes.
   */
  unavailable_pack_files: z.array(z.object({ path: z.string(), error: z.string() })).optional(),
  /**
   * The captured packs that were installed from a folder. Here and not in `installed_plugins`,
   * whose records need a commit: an older Archon would refuse the whole manifest.
   */
  installed_folder_packs: z.array(installedFolderPackRecordSchema).optional(),
};

/**
 * Version 2 is written only when packs installed from GitHub were captured, and records the
 * plugin and commit each came from. A capture without them stays version 1, so an older
 * Archon can still resume it.
 */
export const workflowSourceManifestSchema = z.discriminatedUnion('version', [
  z.object({ version: z.literal(1), ...manifestFields }),
  z.object({
    version: z.literal(2),
    ...manifestFields,
    installed_plugins: z.array(installedPluginRecordSchema).min(1),
  }),
]);

export type WorkflowSourceManifest = z.infer<typeof workflowSourceManifestSchema>;

/** Where a run's executable source came from, and what was frozen. */
export interface WorkflowSourceCapture {
  /** The authoring directory this was captured from. */
  origin: string;
  manifest: WorkflowSourceManifest;
  /** Pinned identity retained for every later filesystem-backed read. */
  anchor: WorkflowSourceAnchor;
}

/**
 * The content key of the capture at `root`: the name of its entry in the shared source store,
 * recorded on the run and rechecked whenever a keyed capture is loaded.
 *
 * Two captures share an entry only when a run reading either would execute the same thing:
 * the same file bytes (the manifest's digest), the same resolution settings and installed
 * pack records (which load compares and child runs read, and which the digest does not
 * cover), and the same tree shape: every directory, empty ones included, and every file's
 * permission bits, which the copy preserves and the digest does not cover either.
 *
 * Fields that describe one capture rather than what it executes are left out: when it was
 * taken, the authoring directory it came from, the Archon that took it, and the workflow an
 * older build stamped on it. The run row records its own origin and capture time.
 *
 * `installed_folder_packs` is left out for an older Archon: it drops the field when it parses the
 * manifest, and a key made with it would stop that Archon from resuming the run. The packs'
 * bytes and modes are in the key already, so the digest tells no two entries apart, with one
 * exception: a capture never holds `.env` files, so two installs that differ only there share an
 * entry, and with it the digest recorded first.
 *
 * Fields are removed by name, so a field added to the manifest later separates entries until
 * someone decides it may be shared.
 *
 * `manifest` is the one the caller already read from `root`, so the key and the caller's
 * digest and settings checks use the same read of it.
 */
export async function entryKey(root: string, manifest: WorkflowSourceManifest): Promise<string> {
  const {
    captured_at: _capturedAt,
    origin: _origin,
    engine_version: _engineVersion,
    workflow_name: _workflowName,
    installed_folder_packs: _installedFolderPacks,
    ...shared
  } = manifest;
  const hash = createHash('sha256').update(JSON.stringify(shared));
  for (const line of (await treeShape(root, '')).sort()) hash.update('\n').update(line);
  return hash.digest('hex');
}

/** One line per directory and file under `dir`: its path and its permission bits. */
async function treeShape(dir: string, rel: string): Promise<string[]> {
  const lines: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = rel === '' ? entry.name : `${rel}/${entry.name}`;
    const { mode } = await stat(join(dir, entry.name));
    const bits = (mode & 0o777).toString(8);
    if (entry.isDirectory()) {
      lines.push(`d ${path} ${bits}`, ...(await treeShape(join(dir, entry.name), path)));
    } else if (entry.isFile()) {
      lines.push(`f ${path} ${bits}`);
    }
  }
  return lines;
}

/** One captured file's contribution to the capture digest. */
export interface DigestEntry {
  /** Capture-relative path, platform separator. */
  readonly relPath: string;
  /** sha256 of the file's bytes, hex. */
  readonly hash: string;
}

/**
 * Fold per-file digests into the capture's digest.
 *
 * Path-and-bytes, sorted, so the value depends only on what was captured and never on
 * walk order or timestamps. The sort compares the platform-separated path and the hash
 * takes the `/`-normalized one; both halves are load-bearing for compatibility, because a
 * capture written by an older build is re-verified by this function and any change to
 * either would read as tampering. The manifest is excluded because it carries this value.
 */
export function foldDigest(entries: readonly DigestEntry[]): string {
  const hash = createHash('sha256');
  const sorted = [...entries].sort((a, b) =>
    a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0
  );
  for (const entry of sorted) {
    hash.update(entry.relPath.split(sep).join('/'));
    hash.update('\0');
    hash.update(entry.hash);
    hash.update('\n');
  }
  return hash.digest('hex');
}

/**
 * Hash every file under `root`, reading each one.
 *
 * `skipScope` names a top-level scope directory whose per-file digests the caller already
 * holds — the bundled scope, written from bytes this process is still holding. Everything
 * else is read here, which is what makes the digest a statement about bytes, not paths.
 */
export async function digestEntries(root: string, skipScope?: string): Promise<DigestEntry[]> {
  const entries: DigestEntry[] = [];

  const walk = async (dir: string, rel: string): Promise<void> => {
    const dirEntries = await readdir(dir, { withFileTypes: true });
    for (const entry of dirEntries) {
      const relPath = rel === '' ? entry.name : join(rel, entry.name);
      if (entry.isDirectory()) {
        if (rel === '' && entry.name === skipScope) continue;
        await walk(join(dir, entry.name), relPath);
      } else if (entry.isFile()) {
        if (relPath === MANIFEST_FILE) continue;
        const content = await readFile(join(dir, entry.name));
        entries.push({ relPath, hash: createHash('sha256').update(content).digest('hex') });
      }
    }
  };
  await walk(root, '');

  return entries;
}

export async function writeManifest(
  captureRoot: string,
  manifest: WorkflowSourceManifest
): Promise<void> {
  await writeFile(join(captureRoot, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
}

export async function readManifest(captureRoot: string): Promise<WorkflowSourceManifest> {
  let raw: string;
  try {
    raw = await readFile(join(captureRoot, MANIFEST_FILE), 'utf-8');
  } catch (error) {
    if (isSystemError(error) && error.code === 'EISDIR') {
      throw new WorkflowSourceIntegrityError(
        `Workflow source manifest at ${captureRoot} is a directory`,
        join(captureRoot, MANIFEST_FILE)
      );
    }
    throw sourceReadError(join(captureRoot, MANIFEST_FILE), error);
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (error) {
    throw new WorkflowSourceIntegrityError(
      `Workflow source manifest at ${captureRoot} is not valid JSON: ${(error as Error).message}`,
      join(captureRoot, MANIFEST_FILE)
    );
  }
  const parsed = workflowSourceManifestSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new WorkflowSourceIntegrityError(
      `Workflow source manifest at ${captureRoot} is not a shape this build understands: ${parsed.error.message}`,
      join(captureRoot, MANIFEST_FILE)
    );
  }
  return parsed.data;
}
