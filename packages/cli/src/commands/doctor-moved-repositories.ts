import { randomUUID } from 'node:crypto';
import {
  hostForgeAccess,
  publicError,
  type ProjectForgeAccess,
} from '@archon/adapters/project-forge-access';
import { operatorDeclarations } from '@archon/core/operations/operator-declarations';
import { planProjectFollow } from '@archon/core/services/project-follow';
import { readRemoteIdentities } from '@archon/core/services/registration-remote';
import type { Codebase } from '@archon/core';
import { remoteWithoutCredentials } from '@archon/forge';
import { repoCredentialSource } from '@archon/forge/dispatch';
import type { PluginDiscovery } from '@archon/forge/discovery';
import type { ForgeError } from '@archon/forge/operations';
import { mapWithLimit } from '@archon/workflows/utils/map-with-limit';
import { shellWord } from '@archon/workflows/shell-word';
import { doctorLog, type CheckResult } from './doctor-check';

const LABEL = 'Project repositories';
const DOCS =
  'https://archon.diy/reference/troubleshooting/#a-repository-was-renamed-or-transferred';
const READS_AT_ONCE = 8;
const READ_TIMEOUT_MS = 10_000;
const CHECK_TIMEOUT_MS = 30_000;

export interface MovedRepositoriesDeps {
  projects: readonly Codebase[];
  /** False on a file store, which cannot rename a project. */
  renames: boolean;
  /** Called only when a project has a remote to ask about. */
  forge: () => Promise<{ access: ProjectForgeAccess; userId: string | undefined }>;
  /** Bounds the whole check; tests pass one already aborted. */
  signal?: AbortSignal;
}

async function loadMovedRepositoriesDeps(): Promise<MovedRepositoriesDeps> {
  const [{ createCliCommandHost, createProjectCredentialEnv }, { loadStoreSelection }] =
    await Promise.all([
      import('../utils/command-host'),
      import('@archon/core/config/store-selection'),
    ]);
  const { records } = await createCliCommandHost();
  return {
    projects: await records.codebases.listCodebaseClaims(),
    renames: (await loadStoreSelection()) !== 'files',
    forge: async () => {
      const { resolveCliUser } = await import('../utils/cli-user');
      const user = await resolveCliUser(cliId =>
        records.users.findUserByPlatformIdentity('cli', cliId)
      );
      // Reading as nobody could spend the shared credential for a user who has their own.
      if (user.kind === 'unresolved') throw user.error;
      const credentialEnv = await createProjectCredentialEnv();
      return {
        access: { ...hostForgeAccess(), credentialEnv },
        userId: user.kind === 'user' ? user.userId : undefined,
      };
    },
  };
}

/** Where a project's recorded remote leads: `unknown` is never a move. */
type Whereabouts =
  | { kind: 'same' }
  | { kind: 'moved'; host: string; from: string; to: string }
  | { kind: 'unknown'; reason: string; maybeMoved?: true };

/**
 * Report each project whose recorded remote its forge now answers under another repository,
 * with the command that makes the project follow it. It only reads. A move is the forge's own
 * answer; whatever kept the forge from answering is one skipped result, never a move.
 */
export async function checkMovedRepositories(
  loadDeps: () => Promise<MovedRepositoriesDeps> = loadMovedRepositoriesDeps
): Promise<CheckResult[]> {
  const skip = (message: string): CheckResult => ({ label: LABEL, status: 'skip', message });
  let deps: MovedRepositoriesDeps;
  let access: ProjectForgeAccess;
  let userId: string | undefined;
  let discovery: PluginDiscovery;
  let asked: (Codebase & { repository_url: string })[];
  try {
    deps = await loadDeps();
    asked = deps.projects.flatMap(project =>
      project.kind !== 'folder' && project.repository_url
        ? [{ ...project, repository_url: project.repository_url }]
        : []
    );
    if (asked.length === 0) return [skip('no project has a recorded remote')];
    ({ access, userId } = await deps.forge());
    discovery = await access.discover();
  } catch (err) {
    doctorLog().debug({ err }, 'doctor.moved_repositories_unavailable');
    return [
      skip(
        'could not check whether a repository was renamed or transferred: the projects or their forge plugins could not be read (archon --verbose doctor shows why)'
      ),
    ];
  }

  const signal = deps.signal ?? AbortSignal.timeout(CHECK_TIMEOUT_MS);
  const answers = await mapWithLimit(asked, READS_AT_ONCE, project =>
    beforeAbort(
      signal,
      whereabouts(project, project.repository_url, access, userId, discovery, signal)
    )
  );
  let same = 0;
  const unknown: string[] = [];
  const moved: { project: Codebase; to: Extract<Whereabouts, { kind: 'moved' }> }[] = [];
  for (const [index, answer] of answers.entries()) {
    const project = asked[index];
    if (answer.status === 'rejected') {
      doctorLog().debug(
        { err: answer.reason, project: project.id },
        'doctor.repository_read_failed'
      );
      unknown.push(
        `"${project.name}": ${signal.aborted ? 'the check ran out of time' : 'its repository could not be read'}`
      );
    } else if (answer.value.kind === 'moved') moved.push({ project, to: answer.value });
    else if (answer.value.kind === 'same') same++;
    else
      unknown.push(
        `"${project.name}": ${answer.value.reason}${answer.value.maybeMoved ? `. A renamed or transferred repository can look like this: ${DOCS}` : ''}`
      );
  }

  const results: CheckResult[] = [];
  if (moved.length > 0) {
    const { projects, renames } = deps;
    const known = await readRemoteIdentities(projects);
    for (const { project, to } of moved)
      results.push({
        label: LABEL,
        status: 'warn',
        message:
          `project "${project.name}" (${project.id}) records ${to.host}/${to.from}, which is now ${to.host}/${to.to}. ` +
          (renames
            ? await followStep(project, to, projects, known)
            : 'This install keeps its records in files, and that store cannot rename a project.'),
      });
  }
  if (unknown.length > 0)
    results.push(
      skip(`could not check whether these repositories moved:\n  ${unknown.join('\n  ')}`)
    );
  if (same > 0)
    results.push({
      label: LABEL,
      status: 'pass',
      message: `${String(same)} recorded remote(s) lead to the same repository`,
    });
  return results;
}

/** Settles as `work` does, or rejects once `signal` aborts: not every step of a read takes it. */
async function beforeAbort<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  const aborted = Promise.withResolvers<never>();
  const abort = (): void => {
    aborted.reject(signal.reason);
  };
  if (signal.aborted) abort();
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([work, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

async function whereabouts(
  project: Codebase,
  remote: string,
  access: ProjectForgeAccess,
  userId: string | undefined,
  discovery: PluginDiscovery,
  signal: AbortSignal
): Promise<Whereabouts> {
  const options = { discovery, signal, timeoutMs: READ_TIMEOUT_MS };
  const failed = (error: ForgeError): Whereabouts => ({
    kind: 'unknown',
    reason: publicError(error).message,
    // The credential may see the old repository only, or the forge may keep no redirect.
    ...(error.kind === 'not_found' ? { maybeMoved: true } : {}),
  });
  const { response: resolved } = await access.dispatch(
    { operationId: randomUUID(), op: 'resolve', remote: remoteWithoutCredentials(remote) },
    options
  );
  if (!resolved.ok) return failed(resolved.error);
  if (resolved.result.op !== 'resolve' || resolved.result.value.kind === 'none')
    return { kind: 'unknown', reason: 'no forge plugin serves its remote' };
  const { repo } = resolved.result.value;
  const source = repoCredentialSource(repo, discovery);
  let credentialEnv: NodeJS.ProcessEnv | undefined;
  if (source) {
    try {
      credentialEnv = await access.credentialEnv(project, userId, source);
    } catch (err) {
      // The cause may name an account or an installation, so it stays in the log.
      doctorLog().debug({ err, project: project.id }, 'doctor.repository_credential_failed');
      return {
        kind: 'unknown',
        reason: 'Archon could not resolve the forge credential for this project',
        maybeMoved: true,
      };
    }
  }
  const { response } = await access.dispatch(
    { operationId: randomUUID(), op: 'repo.identity', repo },
    { ...options, credentialEnv, appRefreshInCredentialEnv: true }
  );
  if (!response.ok) return failed(response.error);
  if (response.result.op !== 'repo.identity')
    return { kind: 'unknown', reason: 'the forge answered another operation' };
  const { current_path: to } = response.result.value;
  return to.toLowerCase() === repo.path.toLowerCase()
    ? { kind: 'same' }
    : { kind: 'moved', host: repo.host, from: repo.path, to };
}

/** The command that follows the move, alone on its line, or what stands in its way. */
async function followStep(
  project: Codebase,
  { from, to }: { from: string; to: string },
  projects: readonly Codebase[],
  known: Awaited<ReturnType<typeof readRemoteIdentities>>
): Promise<string> {
  // A name of the operator's own stays; one that is the old repository follows it.
  const name = project.name.toLowerCase() === from.toLowerCase() ? to : project.name;
  let plan: Awaited<ReturnType<typeof planProjectFollow>>;
  try {
    plan = await planProjectFollow(project, projects, { name, repository: to }, known);
  } catch (err) {
    plan = { kind: 'refused', reason: err instanceof Error ? err.message : String(err) };
  }
  if (plan.kind === 'refused') return `The project cannot follow it yet: ${plan.reason}`;
  if (plan.kind === 'blocked')
    return (
      `The rename is blocked: project "${plan.by.name}" (${plan.by.id}) already has ` +
      `${plan.holds === 'name' ? `the name "${name}"` : 'that repository'}. How to resolve it: ${DOCS}`
    );
  const { command } = operatorDeclarations.projectRename.cli;
  return (
    'To follow it, run this command. It changes the project, and the git remotes in ' +
    `${project.default_cwd} that point at the old repository:\n` +
    `archon ${command.join(' ')} --project ${shellWord(project.id)} --name ${shellWord(name)} --repository ${shellWord(to)}`
  );
}
