/**
 * What a client asks Archon's loopback git credential source (`git-credential-source.ts` in
 * `@archon/core`) and what it answers. `archon forge` asks with this shape, and the shell
 * helper `git-credential-archon.sh` writes the same JSON. Unknown keys are ignored on both
 * sides, so either may gain one while processes of an older Archon still run.
 */
import { z } from 'zod';

/** The source's one route, answered to `POST` on 127.0.0.1. */
export const GIT_CREDENTIAL_PATH = '/git-credential';

/** What git asks about (protocol, host, path), plus the caller's credential. */
export const gitCredentialRequestSchema = z.object({
  protocol: z.string(),
  host: z.string(),
  path: z.string().optional(),
  credential: z.string().optional(),
  /**
   * The `owner/repo` of the project the engine acts for, whose reach then applies. Read only
   * with the engine's credential: a run or a chat turn always has its own project's reach.
   */
  project: z.string().optional(),
});
export type GitCredentialRequest = z.infer<typeof gitCredentialRequestSchema>;

export const gitCredentialAnswerSchema = z.union([
  z.object({ token: z.string().min(1) }),
  z.object({
    error: z.string(),
    /** The one refusal with a remedy: list the repository for `project`. */
    refused: z.literal('outside_reach').optional(),
    /** The `githubApp.tokenRepositories` key of the project that was refused. */
    project: z.string().optional(),
  }),
]);
export type GitCredentialAnswer = z.infer<typeof gitCredentialAnswerSchema>;
