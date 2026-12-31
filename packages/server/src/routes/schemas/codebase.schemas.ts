/**
 * Zod schemas for codebase API endpoints.
 */
import { z } from '@hono/zod-openapi';
import {
  codebaseRowSchema,
  codebaseSourceSchema,
  projectBaseBranchInspectionSchema,
} from '@archon/core/schemas/codebase';
import { targetProjectSchema } from '@archon/core/operations/run-target';
import { storedCheckoutProblemSchema } from '@archon/core/utils/codebase-path';

/** A codebase record (wire shape with ISO string dates). */
export const codebaseSchema = codebaseRowSchema
  // Stored columns that are not part of the API: `project list` answers the project's key, and
  // `commands` is a copy no longer kept.
  .omit({ storage_key: true, commands: true })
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
      duplicate_of: targetProjectSchema.optional().openapi({
        description:
          'The project that stands for the remote of this one, by ID and name: the oldest that shares it. Absent when this project stands for its own remote, has none, or remotes could not be compared. A client that wants one row for each remote leaves out the rows that have it.',
      }),
      problem: storedCheckoutProblemSchema.optional().openapi({
        description:
          'What is wrong with the checkout of this project, with the operation that repairs it. Absent when the checkout can be used.',
      }),
    })
  )
  .openapi('CodebaseListResponse');

/** Path params for routes with :id (codebase ID). */
export const codebaseIdParamsSchema = z.object({ id: z.string() });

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
