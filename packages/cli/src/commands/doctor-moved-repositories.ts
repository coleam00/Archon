import { randomUUID } from 'node:crypto';
import {
  hostForgeAccess,
  publicError,
  type ProjectForgeAccess,
} from '@archon/adapters/project-forge-access';
import { operatorDeclarations } from '@archon/core/operations/operator-declarations';
import { planProjectFollow } from '@archon/core/services/project-follow';
import {
  readRemoteIdentities,
  type RemoteIdentities,
} from '@archon/core/services/registration-remote';
import type { RemoteAliases } from '@archon/core/services/project-registration-identity';
import type { Codebase } from '@archon/core';
import { remoteWithoutCredentials } from '@archon/forge';
import { repoCredentialSource } from '@archon/forge/dispatch';
import type { PluginDiscovery } from '@archon/forge/discovery';
import type { ForgeError } from '@archon/forge/operations';
import { mapWithLimit } from '@archon/workflows/utils/map-with-limit';
import { shellWord } from '@archon/paths/shell-word';
import { doctorLog, fixesOf, resultsOf, type CheckResult } from './doctor-check';

const { pass, warn, skip } = resultsOf('Project repositories');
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
  | { kind: 'unknown'; reason: string; fixes?: readonly string[] };

interface Located {
  project: Codebase;
  at: Whereabouts;
}

const MAYBE_MOVED = `A renamed or transferred repository can look like this: ${DOCS}`;
/** Prints the log line that names the cause. */
const SHOW_WHY = 'archon --verbose doctor';

/**
 * Report each project whose recorded remote its forge now answers under another repository,
 * with the command that makes the project follow it. It only reads. A move is the forge's own
 * answer; whatever kept the forge from answering is one skipped result, never a move.
 */
export async function checkMovedRepositories(
  loadDeps: () => Promise<MovedRepositoriesDeps> = loadMovedRepositoriesDeps
): Promise<CheckResult[]> {
  let deps: MovedRepositoriesDeps;
  let located: Located[];
  let remoteAliases: RemoteAliases;
  try {
    deps = await loadDeps();
    ({ located, remoteAliases } = await locateRepositories(deps));
  } catch (err) {
    doctorLog().debug({ err }, 'doctor.moved_repositories_unavailable');
    return [
      skip(
        `could not check whether a repository was renamed or transferred: the projects or their forge plugins could not be read (${SHOW_WHY} shows why)`,
        [SHOW_WHY]
      ),
    ];
  }
  if (located.length === 0) return [skip('no project has a recorded remote', [])];

  const results = await movedResults(deps, located, remoteAliases);
  const unknown = located.flatMap(({ project, at }) =>
    at.kind === 'unknown' ? [`"${project.name}": ${at.reason}`] : []
  );
  if (unknown.length > 0)
    results.push(
      skip(
        `could not check whether these repositories moved:\n  ${unknown.join('\n  ')}`,
        located.flatMap(({ at }) => (at.kind === 'unknown' ? (at.fixes ?? []) : []))
      )
    );
  const same = located.filter(({ at }) => at.kind === 'same').length;
  if (same > 0)
    results.push(pass(`${String(same)} recorded remote(s) lead to the same repository`));
  return results;
}

/**
 * Ask each project's forge where its recorded remote leads; one failure keeps the others'
 * answers. `remoteAliases` are those of the plugins it asked.
 */
async function locateRepositories(
  deps: MovedRepositoriesDeps
): Promise<{ located: Located[]; remoteAliases: RemoteAliases }> {
  const asked = deps.projects.flatMap(project =>
    project.kind !== 'folder' && project.repository_url
      ? [{ project, remote: project.repository_url }]
      : []
  );
  if (asked.length === 0) return { located: [], remoteAliases: {} };
  const { access, userId } = await deps.forge();
  const discovery = await access.discover();
  const signal = deps.signal ?? AbortSignal.timeout(CHECK_TIMEOUT_MS);
  const answers = await mapWithLimit(asked, READS_AT_ONCE, ({ project, remote }) =>
    beforeAbort(signal, whereabouts(project, remote, access, userId, discovery, signal))
  );
  const located = answers.map((answer, index): Located => {
    const { project } = asked[index];
    if (answer.status === 'fulfilled') return { project, at: answer.value };
    doctorLog().debug({ err: answer.reason, project: project.id }, 'doctor.repository_read_failed');
    const reason = signal.aborted
      ? 'the check ran out of time'
      : 'its repository could not be read';
    return { project, at: { kind: 'unknown', reason } };
  });
  return { located, remoteAliases: Object.fromEntries(discovery.remoteAliases) };
}

async function movedResults(
  { projects, renames }: MovedRepositoriesDeps,
  located: readonly Located[],
  remoteAliases: RemoteAliases
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  let known: RemoteIdentities | undefined;
  for (const { project, at } of located) {
    if (at.kind !== 'moved') continue;
    known ??= await readRemoteIdentities(projects, remoteAliases);
    const step = renames
      ? await followStep(project, at, projects, remoteAliases, known)
      : {
          text: 'This install keeps its records in files, and that store cannot rename a project.',
          fixes: [],
        };
    results.push(
      warn(
        `project "${project.name}" (${project.id}) records ${at.host}/${at.from}, which is now ${at.host}/${at.to}. ${step.text}`,
        step.fixes
      )
    );
  }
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
  const failed = (error: ForgeError): Whereabouts => {
    const reason = publicError(error).message;
    // Not found also means the credential cannot see where the repository went.
    return error.kind === 'not_found'
      ? { kind: 'unknown', reason: `${reason}. ${MAYBE_MOVED}`, fixes: [MAYBE_MOVED] }
      : { kind: 'unknown', reason };
  };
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
        reason: `Archon could not resolve the forge credential for this project (${SHOW_WHY} shows why). ${MAYBE_MOVED}`,
        fixes: [SHOW_WHY, MAYBE_MOVED],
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

/** What the operator does next: the command that follows the move, or what stands in its way. */
async function followStep(
  project: Codebase,
  { from, to }: { from: string; to: string },
  projects: readonly Codebase[],
  remoteAliases: RemoteAliases,
  known: RemoteIdentities
): Promise<{ text: string; fixes: readonly string[] }> {
  // A name of the operator's own stays; one that is the old repository follows it.
  const name = project.name.toLowerCase() === from.toLowerCase() ? to : project.name;
  let plan: Awaited<ReturnType<typeof planProjectFollow>>;
  try {
    plan = await planProjectFollow(
      project,
      projects,
      { name, repository: to },
      remoteAliases,
      known
    );
  } catch (err) {
    plan = {
      kind: 'refused',
      reason: err instanceof Error ? err.message : String(err),
      fixes: fixesOf(err),
    };
  }
  if (plan.kind === 'refused')
    return { text: `The project cannot follow it yet: ${plan.reason}`, fixes: plan.fixes };
  if (plan.kind === 'blocked') {
    const fix = `How to resolve it: ${DOCS}`;
    const text =
      `The rename is blocked: project "${plan.by.name}" (${plan.by.id}) already has ` +
      `${plan.holds === 'name' ? `the name "${name}"` : 'that repository'}. ${fix}`;
    return { text, fixes: [fix] };
  }
  const { command } = operatorDeclarations.projectRename.cli;
  const follow = `archon ${command.join(' ')} --project ${shellWord(project.id)} --name ${shellWord(name)} --repository ${shellWord(to)}`;
  // The command is alone on its line, so it can be copied.
  const text =
    'To follow it, run this command. It changes the project, and the git remotes in ' +
    `${project.default_cwd} that point at the old repository:\n${follow}`;
  return { text, fixes: [follow] };
}
