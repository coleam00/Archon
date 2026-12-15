/**
 * The one rule for what a user-supplied project reference names, shared by every
 * chat command, chat tool and CLI flag that takes one.
 */

export type ProjectReference<T> =
  | { kind: 'found'; project: T }
  | { kind: 'not_found' }
  | { kind: 'ambiguous'; candidates: readonly T[] };

/**
 * Resolve a project id, then an exact (case-sensitive) name. Names are not unique
 * in storage, so a name two rows share is ambiguous and returned with its
 * candidates, never guessed. Each caller words not_found and ambiguous itself.
 */
export function resolveProjectReference<T extends { id: string; name: string }>(
  projects: readonly T[],
  spec: string
): ProjectReference<T> {
  const byId = projects.find(project => project.id === spec);
  if (byId) return { kind: 'found', project: byId };
  const byName = projects.filter(project => project.name === spec);
  if (byName.length > 1) return { kind: 'ambiguous', candidates: byName };
  const [named] = byName;
  return named ? { kind: 'found', project: named } : { kind: 'not_found' };
}

/**
 * The one message for a project name several projects share, naming each candidate id: the
 * `project_ambiguous` operation refusal, the attention-feed project lookup, and the CLI
 * `--project` selectors.
 */
export function ambiguousProjectNameMessage(
  spec: string,
  candidates: readonly { id: string }[]
): string {
  return `Project name '${spec}' matches ${String(candidates.length)} projects (${candidates
    .map(candidate => candidate.id)
    .join(', ')}). Name one by id.`;
}
