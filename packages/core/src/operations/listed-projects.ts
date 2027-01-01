/**
 * The registered projects as a run or a start names them: for a list, the one a caller scopes it
 * to and each listed run's, from one read (`readListedProjects`); for one of them, its own
 * (`readListedProject`).
 */
import { storageKeyToRecord } from '@archon/paths/archon-paths';
import type { ListedProject } from '@archon/workflows/run-fields';
import { z } from 'zod';
import { resolveTargetProject, type ProjectTargetRefusal, type RunTargetDeps } from './run-target';

/** How a list takes its scope, a list of runs or the attention feed: one project, or the whole install. */
export const listScopeInput = {
  project: z
    .string()
    .min(1)
    .optional()
    .describe('One project, by id, name or key; without it, the whole install'),
  all: z.literal(true).optional().describe('The whole install, every project'),
} as const;

export interface ListedProjects {
  /** The project the list is scoped to; null for the whole install. */
  scope: ListedProject | null;
  /** The registered project a run records; null for a run in none. */
  of(codebaseId: string | null): ListedProject | null;
}

type Codebases = RunTargetDeps['runTargets']['codebases'];

function projectLookup(
  claims: Awaited<ReturnType<Codebases['listCodebaseClaims']>>
): ListedProjects['of'] {
  const byId = new Map(
    claims.map(claim => [
      claim.id,
      { id: claim.id, name: claim.name, key: storageKeyToRecord(claim) },
    ])
  );
  return codebaseId => (codebaseId === null ? null : (byId.get(codebaseId) ?? null));
}

/** Reads the registered projects, for a list that takes no scope from its caller. */
export const registeredProjects = async (codebases: Codebases): Promise<ListedProjects['of']> =>
  projectLookup(await codebases.listCodebaseClaims());

/** The registered project `codebaseId` of one run or start; null when it is in none. */
export const readListedProject = async (
  codebases: Codebases,
  codebaseId: string | null
): Promise<ListedProject | null> => (await registeredProjects(codebases))(codebaseId);

/** Reads the registered projects, and resolves `spec` (an id, name or key) when one is given. */
export async function readListedProjects(
  codebases: Codebases,
  spec: string | undefined
): Promise<{ ok: true; projects: ListedProjects } | { ok: false; refusal: ProjectTargetRefusal }> {
  const claims = await codebases.listCodebaseClaims();
  const of = projectLookup(claims);
  if (spec === undefined) return { ok: true, projects: { scope: null, of } };
  const resolved = await resolveTargetProject({ listCodebaseClaims: async () => claims }, spec);
  return resolved.ok
    ? { ok: true, projects: { scope: of(resolved.project.codebaseId), of } }
    : resolved;
}
