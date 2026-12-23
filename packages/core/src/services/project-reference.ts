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
 * Resolve a project id, then an exact (case-sensitive) name or, with `keyOf`, project key.
 * A name another project was stored under is its key, so text that names one project and
 * keys another is ambiguous and returned with its candidates, never guessed. Names are not
 * unique in storage either. A project whose key is null has none, and no text matches it by key.
 * Each caller words not_found and ambiguous itself.
 */
export function resolveProjectReference<T extends { id: string; name: string }>(
  projects: readonly T[],
  spec: string,
  keyOf?: (project: T) => string | null
): ProjectReference<T> {
  const byId = projects.find(project => project.id === spec);
  if (byId) return { kind: 'found', project: byId };
  const named = projects.filter(project => project.name === spec || keyOf?.(project) === spec);
  if (named.length > 1) return { kind: 'ambiguous', candidates: named };
  const [project] = named;
  return project ? { kind: 'found', project } : { kind: 'not_found' };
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
 * The one message for a name or key several projects answer to, naming each candidate id: the
 * `project_ambiguous` operation refusal, the attention-feed project lookup, and the CLI
 * `--project` selectors.
 */
export function ambiguousProjectNameMessage(
  spec: string,
  candidates: readonly { id: string }[]
): string {
  return `Project '${spec}' matches ${String(candidates.length)} projects (${candidates
    .map(candidate => candidate.id)
    .join(', ')}). Name one by id.`;
}
