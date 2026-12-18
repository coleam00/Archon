import type { paths } from '@/lib/api.generated';

type StartBody = paths['/api/run/start']['post']['requestBody']['content']['application/json'];

/** What the console's launch asks `runStart` for, in the console's own words. */
export interface StartRunArgs {
  /** The project's id (its codebase id), which `runStart` takes as its `project`. */
  projectId: StartBody['project'];
  workflow: StartBody['workflow'];
  message: NonNullable<StartBody['message']>;
  /**
   * Values for the workflow's declared `inputs:` (#2554), keyed by input name.
   * Omitted names take their declared default; a missing required input is refused by
   * the server before any worktree, clone, or AI cost.
   */
  inputs?: NonNullable<StartBody['inputs']>;
  /** Tier or `@alias` rebindings for this run, `name: model`. */
  model?: NonNullable<StartBody['model']>;
  /** Prior terminal run id to continue with `--adopt` semantics. */
  adoptRunId?: StartBody['adopt'];
}
