/**
 * What a stored project key shows as. Items, holds and credential defaults carry the key of
 * their project, which a rename keeps, so the key can read as an old name, or as the name
 * another project took since. Text for people and the commands it prints take the registered
 * project that has the key now (`IProjectStore.getProjectByKey`) and come through here; JSON
 * keeps the key.
 */
import { z } from 'zod';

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
export function projectSelector(projectKey: string, project: RegisteredProject | null): string {
  return project?.id ?? projectKey;
}
