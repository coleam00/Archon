/** The project key of a registered project, read inside a caller's transaction. */
import { projectKeyForCodebase } from '@archon/paths';
import type { Codebase } from '../schemas/codebase';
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

/** Null when `codebaseId` names no registered project. */
export async function codebaseProjectKey(
  query: TransactionQuery,
  codebaseId: string | undefined
): Promise<string | null> {
  const { rows } = await query<ProjectKeyRow>(
    `SELECT ${PROJECT_KEY_COLUMNS} FROM remote_agent_codebases WHERE id = $1`,
    [codebaseId ?? null]
  );
  const codebase = rows[0];
  return codebase ? projectKeyForCodebase(codebase, codebase.default_cwd) : null;
}
