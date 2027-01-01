/** Where a run's definitions and its pack settings came from, as its source record holds them. */
import { z } from 'zod';
import { isAbsolute } from 'path';

const absolutePathSchema = z
  .string()
  .refine(p => isAbsolute(p), { message: 'must be an absolute path' });

/** The definition files one layer takes from a checkout, relative to the project's root. */
export const definitionFilesSchema = z.array(
  z.object({
    path: z.string().min(1),
    change: z.enum(['modified', 'added', 'deleted', 'ignored']),
  })
);
export type DefinitionFiles = z.infer<typeof definitionFilesSchema>;

/**
 * Where a run's project definitions (workflows, commands, scripts, an in-repository pack,
 * `.archon/config.yaml`) came from. Its pack settings have a record of their own
 * ({@link runPackSettingsSchema}), since an explicit source does not supply them.
 *
 * - `base`: the base branch commit fetched at the start, with the files uncommitted in the
 *   operator's checkout laid on top. `local_files` names every file taken from the
 *   checkout. The capture holds the project config, under `project/.archon/config.yaml`.
 *   A child of such a run records its parent's and adds `run_files`.
 * - `checkout`: an in-place run reads its checkout as it is; the checkout is its one commit.
 * - `source`: an explicit source (`--workflow-source`, `launch.discoveryCwd`), read as it is.
 */
export const runDefinitionsSchema = z.discriminatedUnion('from', [
  z.object({
    from: z.literal('base'),
    /** Absent when the repository has no remote: the base is then a local branch. */
    remote: z.string().min(1).optional(),
    branch: z.string().min(1),
    commit: z.string().min(1),
    merge_base: z.string().min(1),
    checkout: absolutePathSchema,
    local_files: definitionFilesSchema,
    /**
     * A `workflow:` child's own layer: the definition files its parent's execution
     * checkout changed since the parent started, laid on the parent's captured
     * definitions when the child started. Absent on a run that is not such a child.
     */
    run_files: z
      .object({
        checkout: absolutePathSchema,
        since: z.string().min(1),
        files: definitionFilesSchema,
      })
      .optional(),
  }),
  z.object({ from: z.literal('checkout'), checkout: absolutePathSchema }),
  z.object({ from: z.literal('source'), root: absolutePathSchema }),
]);

/**
 * Where a run's pack settings (`.archon/packs`) came from: the project's base branch commit,
 * with the settings files uncommitted in `checkout` laid on top (`local_files`). Its presence
 * says the capture holds the run's settings, under `project/.archon/packs`, also when the
 * project has no settings file.
 */
export const runPackSettingsSchema = z.object({
  /** Absent when the repository has no remote: the base is then a local branch. */
  remote: z.string().min(1).optional(),
  branch: z.string().min(1),
  commit: z.string().min(1),
  checkout: absolutePathSchema,
  local_files: definitionFilesSchema,
});

export type RunPackSettings = z.infer<typeof runPackSettingsSchema>;

export type RunDefinitions = z.infer<typeof runDefinitionsSchema>;
export type BaseRunDefinitions = Extract<RunDefinitions, { from: 'base' }>;
