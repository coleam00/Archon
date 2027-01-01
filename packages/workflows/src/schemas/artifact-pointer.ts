import { isAbsolute } from 'node:path';
import { z } from 'zod';

/** Reserved `type` discriminator. An object carrying it MUST be a valid pointer. */
export const ARTIFACT_POINTER_TYPE = 'archon_artifact';

/**
 * The pointer shape. Unknown sibling keys are tolerated (an author may label a pointer for
 * their own downstream code); the three engine-owned fields are not optional. Validation
 * against a run lives in `../artifact-pointer`.
 */
export const artifactPointerSchema = z.object({
  type: z.literal(ARTIFACT_POINTER_TYPE),
  run_id: z.string().min(1),
  path: z.string().min(1),
});

export type ArtifactPointer = z.infer<typeof artifactPointerSchema>;

/**
 * A file a question names for its operator to read. `unavailable` is what the pause found
 * when there was nothing to read there; absent means the file was there, or that the ask was
 * left by a completed run, whose result already proved its pointers.
 */
export const questionArtifactSchema = artifactPointerSchema.extend({
  unavailable: z.enum(['missing', 'empty', 'unreadable']).optional(),
});
export type QuestionArtifact = z.infer<typeof questionArtifactSchema>;

/**
 * Why `path` cannot be a pointer's path whatever run it names, or undefined when it can.
 * Completes a sentence that begins with the pointer.
 */
export function artifactPathProblem(path: string): string | undefined {
  if (path.includes('\0')) return 'contains a NUL byte in its path';
  if (isAbsolute(path) || path.startsWith('/') || path.startsWith('\\'))
    return "must use a path relative to this run's artifacts directory, not an absolute one";
  if (path.split(/[\\/]/).includes('..')) return "may not contain '..' path segments";
  return undefined;
}
