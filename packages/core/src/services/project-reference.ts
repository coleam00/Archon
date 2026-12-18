/**
 * The one rule for what a user-supplied project reference names, shared by every
 * chat command, chat tool and CLI flag that takes one.
 */
import { operatorDeclarations } from '../operations/operator-declarations';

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
 * The one message for a project spec that names no project: the `unknown_project` operation
 * refusal (on every operation and HTTP route that takes a project) and the attention-feed
 * project lookup the CLI throws. `byKey` says whether the selector also accepts a project key:
 * the project operations resolve only an id or a name, so offering a key there would be false.
 * It names the read that lists the projects, as an operation every surface has (an MCP client
 * has no CLI) and as its CLI command.
 */
export function unknownProjectMessage(spec: string, { byKey }: { byKey: boolean }): string {
  const selectors = byKey
    ? 'project id, project name or project key'
    : 'project id or project name';
  const list = operatorDeclarations.projectList;
  return `No project matches '${spec}'. Name a project by its ${selectors}; ${list.name} (on the CLI: \`archon ${list.cli.command.join(' ')}\`) shows them.`;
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
