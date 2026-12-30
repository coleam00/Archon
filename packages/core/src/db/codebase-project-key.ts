/** Registered projects and their keys, read inside a caller's transaction or on their own. */
import { storageKeyToRecord } from '@archon/paths';
import type { StoredProjectIdentity } from '@archon/workflows/project-ref';
import type { RegisteredProject } from '@archon/workflows/schemas/registered-project';
import type { Codebase } from '../schemas/codebase';
import { pool } from './connection';
import type { TransactionQuery } from './resource-slots';

/** The columns a project key derives from. */
const PROJECT_KEY_FIELDS = [
  'kind',
  'name',
  'default_cwd',
  'storage_key',
] as const satisfies readonly (keyof Codebase)[];
export const PROJECT_KEY_COLUMNS = PROJECT_KEY_FIELDS.join(', ');
export type ProjectKeyRow = Pick<Codebase, (typeof PROJECT_KEY_FIELDS)[number]>;

/** Null when `codebaseId` names no registered project, or one with no key of its own (`storageKeyToRecord`). */
export async function codebaseProjectKey(
  query: TransactionQuery,
  codebaseId: string | undefined
): Promise<string | null> {
  const codebase = await readProjectIdentity(query, codebaseId ?? null);
  return codebase && storageKeyToRecord(codebase);
}

async function readProjectIdentity(
  query: TransactionQuery,
  id: string | null
): Promise<StoredProjectIdentity | null> {
  const { rows } = await query<ProjectKeyRow & { id: string }>(
    `SELECT id, ${PROJECT_KEY_COLUMNS} FROM remote_agent_codebases WHERE id = $1`,
    [id]
  );
  return rows[0] ?? null;
}

/** See `IProjectStore.getProjectIdentity`. */
export function getProjectIdentity(id: string): Promise<StoredProjectIdentity | null> {
  return readProjectIdentity(pool.query, id);
}

/**
 * Each project key and the registered project that has it: the first, when several share one.
 * A project with no key of its own (`storageKeyToRecord`) is left out, so no key names it.
 */
export function projectsByKey(
  codebases: readonly (ProjectKeyRow & { id: string })[]
): ReadonlyMap<string, RegisteredProject> {
  const projects = new Map<string, RegisteredProject>();
  for (const codebase of codebases) {
    const key = storageKeyToRecord(codebase);
    if (key !== null && !projects.has(key))
      projects.set(key, { id: codebase.id, name: codebase.name });
  }
  return projects;
}

/** `projectsByKey` of every registered project. */
export async function readProjectsByKey(
  query: TransactionQuery
): Promise<ReadonlyMap<string, RegisteredProject>> {
  const { rows } = await query<ProjectKeyRow & { id: string }>(
    `SELECT id, ${PROJECT_KEY_COLUMNS} FROM remote_agent_codebases ORDER BY created_at, id`
  );
  return projectsByKey(rows);
}

/** See `IProjectStore.getProjectByKey`. */
export async function getProjectByKey(projectKey: string): Promise<RegisteredProject | null> {
  return (await readProjectsByKey(pool.query)).get(projectKey) ?? null;
}
