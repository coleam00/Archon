/**
 * The projects a list of runs names: the one a caller scopes it to, and each listed run's, from
 * one read of the registered projects.
 */
import { storageKeyToRecord } from '@archon/paths/archon-paths';
import type { ListedProject } from '@archon/workflows/run-fields';
import { z } from 'zod';
import { resolveTargetProject, type ProjectTargetRefusal, type RunTargetDeps } from './run-target';

/** How a list of runs takes its scope: one project, or the whole install. */
export const listScopeInput = {
  project: z
    .string()
    .min(1)
    .optional()
    .describe('One project, by id, name or key; without it, the whole install'),
  all: z.literal(true).optional().describe('The whole install'),
} as const;

export interface ListedProjects {
  /** The project the list is scoped to; null for the whole install. */
  scope: ListedProject | null;
  /** The registered project a run records; null for a run in none. */
  of(codebaseId: string | null): ListedProject | null;
}

/** Reads the registered projects, and resolves `spec` (an id, name or key) when one is given. */
export async function readListedProjects(
  codebases: RunTargetDeps['runTargets']['codebases'],
  spec: string | undefined
): Promise<{ ok: true; projects: ListedProjects } | { ok: false; refusal: ProjectTargetRefusal }> {
  const claims = await codebases.listCodebaseClaims();
  const byId = new Map(
    claims.map(claim => [
      claim.id,
      { id: claim.id, name: claim.name, key: storageKeyToRecord(claim) },
    ])
  );
  const of: ListedProjects['of'] = codebaseId =>
    codebaseId === null ? null : (byId.get(codebaseId) ?? null);
  if (spec === undefined) return { ok: true, projects: { scope: null, of } };
  const resolved = await resolveTargetProject({ listCodebaseClaims: async () => claims }, spec);
  return resolved.ok
    ? { ok: true, projects: { scope: of(resolved.project.codebaseId), of } }
    : resolved;
}
