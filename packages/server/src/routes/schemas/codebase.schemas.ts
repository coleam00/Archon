/**
 * Zod schemas for codebase API endpoints.
 */
import { z } from '@hono/zod-openapi';
import {
  codebaseRowSchema,
  codebaseSourceSchema,
  codebaseSourceError,
  projectBaseBranchInspectionSchema,
} from '@archon/core/schemas/codebase';

/** A codebase record (wire shape with ISO string dates). */
export const codebaseSchema = codebaseRowSchema
  .extend({
    created_at: z.string().datetime(),
    updated_at: z.string().datetime(),
  })
  .openapi('Codebase');

/** GET /api/codebases response. */
export const codebaseListResponseSchema = z
  .array(
    codebaseSchema.extend({
      item_packs: z.array(z.string()).nullable().openapi({
        description:
          'The keys of the workflow packs with a run on an item of this project, as GET /api/packs/{pack}/graph takes them. Empty when the project has no item on a pack stage; null when the item runs could not be scanned.',
      }),
    })
  )
  .openapi('CodebaseListResponse');

/** Path params for routes with :id (codebase ID). */
export const codebaseIdParamsSchema = z.object({ id: z.string() });

const registrationFields = { base_branch: z.string().trim().min(1).nullable().optional() };
/** POST /api/codebases request body. Exactly one of url or path must be provided. */
export const addCodebaseBodySchema = z
  .union(
    [
      codebaseSourceSchema.options[0].extend(registrationFields),
      codebaseSourceSchema.options[1].extend({
        ...registrationFields,
        folder: z.boolean().optional(),
      }),
    ],
    { error: codebaseSourceError }
  )
  .openapi('AddCodebaseBody');

/**
 * PATCH /api/codebases/:id request body: a rename or a base branch, never both, so a refusal
 * of one never follows a write of the other. `base_branch` is passed on as sent, untrimmed,
 * to the check `archon project set` runs.
 */
export const updateCodebaseBodySchema = z
  .union([
    z.object({ name: z.string().trim().min(1).max(255) }).strict(),
    z
      .object({
        base_branch: z.string().min(1).nullable().openapi({
          description:
            "The branch the project's worktrees start from. `null` follows the remote's default branch when a run starts. `worktree.baseBranch` in the project's `.archon/config.yaml` still outranks it. Refused with 400 for a folder project, an invalid branch name, or a branch the project's reachable remote lacks.",
        }),
      })
      .strict(),
  ])
  .openapi('UpdateCodebaseBody');

/** DELETE /api/codebases/:id query. */
export const deleteCodebaseQuerySchema = z.object({
  force: z.enum(['true', 'false']).optional().openapi({
    description:
      '`true` removes the project and its checkouts even while a run of the project is not terminal, a waiting start or open asks or waits hold a worktree, a run works in the managed clone, or the clone holds another registered project or worktree (removed with it). It skips only those checks: active containers and a worktree Git would refuse to remove (locked, holding an initialized submodule, holding uncommitted or untracked work, or missing from disk while Git still registers it) still keep the project. Without it such a request is refused with 409 and nothing is removed.',
  }),
});

/** DELETE /api/codebases/:id response. */
export const deleteCodebaseResponseSchema = z
  .object({ success: z.boolean() })
  .openapi('DeleteCodebaseResponse');

/** Response for GET /api/codebases/:id/env — returns only keys, never values */
export const codebaseEnvVarsResponseSchema = z
  .object({
    keys: z.array(z.string()),
  })
  .openapi('CodebaseEnvVarsResponse');

/** Body for PUT /api/codebases/:id/env — upsert one key-value pair */
export const setEnvVarBodySchema = z
  .object({
    key: z.string().min(1).max(255),
    value: z.string(),
  })
  .openapi('SetEnvVarBody');

/** Path params for routes with :id/:key */
export const codebaseEnvVarParamsSchema = z.object({
  id: z.string(),
  key: z.string(),
});

/** Response for PUT/DELETE /api/codebases/:id/env */
export const envVarMutationResponseSchema = z
  .object({ success: z.boolean() })
  .openapi('EnvVarMutationResponse');

export const inspectBaseBranchBodySchema = codebaseSourceSchema.meta({
  id: 'InspectBaseBranchBody',
});

export const inspectBaseBranchResponseSchema = projectBaseBranchInspectionSchema.meta({
  id: 'InspectBaseBranchResponse',
});
