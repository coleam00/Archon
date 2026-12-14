import { z } from 'zod';

/**
 * Where a run's repository comes from, as the engine delivers it to a host exec node in
 * `ARCHON_RUN_REPOSITORY` (JSON): the repository the pack's `forge.repository` inputs name,
 * the project's registered repository URL without its credentials, for the forge to
 * resolve, or `null` when the run has neither. A container run receives an empty value.
 */
export const runRepositorySourceSchema = z.union([
  z.object({ repo: z.object({ host: z.string().min(1), path: z.string().min(1) }) }),
  z.object({ remote: z.string().min(1) }),
  z.null(),
]);

export type RunRepositorySource = z.infer<typeof runRepositorySourceSchema>;
