/**
 * Zod schemas for codebase row types.
 */
import { z } from '@hono/zod-openapi';

// ---------------------------------------------------------------------------
// Codebase
// ---------------------------------------------------------------------------

export const codebaseRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  repository_url: z.string().nullable(),
  default_cwd: z.string(),
  default_branch: z.string().nullable(),
  ai_assistant_type: z.string().nullable(),
  /**
   * Project kind discriminator. `'repo'` = a git repository (worktree isolation,
   * branch/PR flows). `'folder'` = Archon applies no git machinery; runs in place
   * by default; the directory may or may not be a git repository.
   * Backfilled to `'repo'` by DB DEFAULT for pre-existing rows.
   */
  kind: z.enum(['repo', 'folder']),
  /**
   * The project's storage identity, recorded at registration and never changed after
   * (`resolveProjectStorageKey`). Null on a row an older version wrote that has not
   * been renamed or moved since; its identity is derived from its name and path.
   */
  storage_key: z.string().nullable(),
  /** No longer written or read: older versions sharing the store still require the key. */
  commands: z.record(z.string(), z.object({ path: z.string(), description: z.string() })),
  created_at: z.date(),
  updated_at: z.date(),
});

export type Codebase = z.infer<typeof codebaseRowSchema>;

export const projectBaseBranchInspectionSchema = z.discriminatedUnion('kind', [
  // A local path already registered: adding it answers with that project unchanged.
  z.object({ kind: z.literal('registered') }),
  // A local path in no git repository: it registers only as a chosen folder project.
  z.object({ kind: z.literal('folder') }),
  z.object({
    kind: z.literal('repo'),
    defaultBranch: z.string().nullable(),
    reason: z
      .enum(['no_remote', 'ambiguous_remote', 'remote_unavailable', 'unknown_head'])
      .nullable(),
  }),
]);

export type ProjectBaseBranchInspection = z.infer<typeof projectBaseBranchInspectionSchema>;

/** Why a base branch was stored without checking that it exists, and how to get it checked. */
export const uncheckedBaseBranchSchema = z.object({
  kind: z.enum(['ambiguous_remote', 'remote_unavailable']),
  message: z.string(),
});

export type UncheckedBaseBranch = z.infer<typeof uncheckedBaseBranchSchema>;

const codebaseSourceError = 'Provide either "url" or "path", not both and not neither';
export const codebaseSourceSchema = z.union(
  [z.object({ url: z.string().min(1) }).strict(), z.object({ path: z.string().min(1) }).strict()],
  { error: codebaseSourceError }
);

type SourceVariant = z.infer<typeof codebaseSourceSchema>;
type UnionKeys<T> = T extends unknown ? keyof T : never;
type ExclusiveSource<T = SourceVariant> = T extends SourceVariant
  ? T & Partial<Record<Exclude<UnionKeys<SourceVariant>, keyof T>, never>>
  : never;
export type CodebaseSource = ExclusiveSource;

export type CreateCodebaseInput = Pick<Codebase, 'name' | 'default_cwd'> &
  Partial<Pick<Codebase, 'default_branch' | 'ai_assistant_type' | 'kind'>> & {
    repository_url?: string;
  };
export const codebaseUpdateFields = [
  'default_cwd',
  'repository_url',
  'default_branch',
] as const satisfies readonly (keyof Codebase)[];

export type UpdateCodebaseInput = Partial<Pick<Codebase, (typeof codebaseUpdateFields)[number]>>;
