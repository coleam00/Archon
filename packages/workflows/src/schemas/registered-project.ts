/**
 * What a stored project key shows as. Items, holds and credential defaults carry the key of
 * their project, which a rename keeps, so the key can read as an old name, or as the name
 * another project took since. Text for people and the commands it prints take the registered
 * project that has the key now (`IProjectStore.getProjectByKey`) and come through here; JSON
 * keeps the key.
 */
import { z } from 'zod';
import { shellWord } from '@archon/paths/shell-word';
import type { ProjectRef } from '../project-ref';

/** The registered project that has a key now. */
export const registeredProjectSchema = z.object({ id: z.string(), name: z.string() });
export type RegisteredProject = z.infer<typeof registeredProjectSchema>;

/** The project's current name; the key when no registered project has it. */
export function projectLabel(projectKey: string, project: RegisteredProject | null): string {
  return project?.name ?? projectKey;
}

/**
 * What a command's `--project` takes: the id, since a key can also be another project's name,
 * which is refused as ambiguous. The key when no registered project has it.
 */
export function projectSelector<Key extends string | undefined>(
  projectKey: Key,
  project: { id: string | null } | null
): string | Key {
  return project?.id ?? projectKey;
}

/**
 * The `--project` of a command an attention entry offers, by the rule of `projectSelector`. An
 * entry with neither a registered project nor an item leaves it to the reader.
 */
export function projectFlag({
  item,
  project,
}: {
  item?: { projectKey: string };
  project: Pick<ProjectRef, 'codebaseId'> | null;
}): string {
  const selector = projectSelector(item?.projectKey, project && { id: project.codebaseId });
  return `--project ${selector === undefined ? '<project>' : shellWord(selector)}`;
}
