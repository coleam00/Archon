/**
 * The manifest reader as it shipped before the shared source store (cd2296df5), frozen so
 * a test can prove a capture published to the store still reads under an older Archon. Its
 * field schemas come from the current modules, which only ever gain shapes.
 */
import { readFile } from 'fs/promises';
import { join } from 'path';
import { z } from 'zod';
import { workflowSourceConfigSchema } from '../../schemas/workflow-run';
import { installedPluginRecordSchema } from '../../schemas/installed-pack-record';
import { WorkflowSourceIntegrityError, isSystemError, sourceReadError } from '../integrity';
import {
  BUNDLED_SCOPE_DIR,
  GLOBAL_SCOPE_DIR,
  INSTALLED_SCOPE_DIR,
  PROJECT_SCOPE_DIR,
} from '../roots';

const MANIFEST_FILE = 'manifest.json';

/**
 * What a capture records about itself.
 *
 * `digest` is the reason this file exists. A directory that merely EXISTS proves nothing
 * about the bytes inside it: a partial restore, an interrupted sync, or an edit under the
 * artifacts tree would all pass an existence check while changing what the run executes.
 * Recomputing the digest on load is what makes the capture authoritative rather than
 * merely present.
 *
 * `engine_version` is recorded, never enforced. It lets someone reading a run afterwards
 * tell "this resumed under a different Archon" apart from "this changed" — including for
 * the bundled scope a binary embeds rather than copies.
 *
 * `workflow_name` is stamped after selection (see `recordSelectedWorkflow`), because
 * the capture is taken BEFORE discovery. That ordering is what stops a run executing one
 * moment's YAML against another moment's scripts.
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
  /** Absent until the caller has selected which workflow this run executes. */
  workflow_name: z.string().optional(),
  /**
   * Entrypoint names of installed packs that could not be read at capture. The packs are
   * left out, so only workflows that name them fail; discovery still reserves the names
   * so a same-named project or global workflow cannot stand in for them.
   */
  unavailable_installed_workflows: z.array(z.string()).optional(),
};

/**
 * Version 2 is written only when installed packs were captured, and records the plugin
 * and commit each came from. A capture without packs stays version 1, so an older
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
