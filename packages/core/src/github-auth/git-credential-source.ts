/**
 * The git credential source: a loopback-only HTTP listener that hands the git, `gh` and
 * `archon forge` of a run or a chat turn (`git-credential-archon.sh`, `gh-archon.sh`,
 * `run-app-token.ts` in `@archon/forge`) GitHub App tokens.
 *
 * Hands out installation tokens only to a caller that presents a credential (see
 * `run-git-credential-binding.ts`), and only for a repository that caller's project reaches:
 * the engine has the reach of the project it names, or else of the requested repository's own, a
 * run or a chat turn its project's
 * (a repository project's own repository and listed reach, a folder project's listed reach),
 * and their credential stops working when the run or the turn ends. This binds requests, it does not
 * isolate same-user processes.
 *
 * SECURITY: the source binds 127.0.0.1 itself, on a port the OS chooses, so no deployment
 * setting (HOST, a reverse proxy, a published container port) can expose it. Processes find
 * it through `ARCHON_GIT_CREDENTIAL_PORT`, which only the process that started it publishes.
 */
import { createLogger } from '@archon/paths';
import { parseOwnerRepo } from '@archon/paths/archon-paths';
import {
  GIT_CREDENTIAL_PATH,
  type GitCredentialAnswer,
  gitCredentialRequestSchema,
} from '@archon/paths/git-credential-request';
import { GIT_CREDENTIAL_ENV_KEY, GIT_CREDENTIAL_PORT_ENV } from '@archon/paths/github-token-env';
import { type GitHubHost, resolveGitHubHost } from '@archon/git';
import { githubAppProject } from '@archon/workflows/run-credential-env';
import {
  type GitCredential,
  type GitHubTokenProject,
  ENGINE_GIT_CREDENTIAL_HOLDER,
  GIT_CREDENTIAL_HASH_METADATA_KEY,
  formatGitCredential,
  gitCredentialMatches,
  hashGitCredentialSecret,
  newGitCredential,
  parseGitCredential,
} from '@archon/workflows/run-git-credential-binding';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { installCredentialHelperScript } from './credential-helper-install';
import { OutsideTokenReachError } from './errors';
import { heldTurn, isTurnHolder } from './turn-git-credentials';
import type { IGitHubAppAuthProvider } from './types';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('github-auth.git-credential-source');
  return cachedLog;
}

/** What the source needs to know about a run that presents a credential. */
export interface GitCredentialRun {
  status: string;
  metadata: Record<string, unknown>;
  /** The run's GitHub project (`githubAppProject`), or null when it has none. */
  project: GitHubTokenProject | null;
}

/** What the source needs to know about a chat turn that presents a credential. */
export interface GitCredentialTurn {
  credentialHash: string;
  /** The turn's GitHub project (`githubAppProject`), or null when it has none. */
  project: GitHubTokenProject | null;
}

export interface GitCredentialHandlerDeps {
  getProjectToken: IGitHubAppAuthProvider['getProjectToken'];
  /** The only GitHub host the source answers for. */
  github: GitHubHost;
  /** The run with this id, or null when there is none. */
  readRun(runId: string): Promise<GitCredentialRun | null>;
  /** The chat turn this holder names, or null once it has ended. */
  readTurn(holder: string): Promise<GitCredentialTurn | null>;
  /** Hash of the engine credential published by `startGitCredentialSource`. */
  engineCredentialHash: string;
}

type GitHubRepository = { owner: string; repo: string };

const RUN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A run may use its credential only while it runs. Its hash is written only then, so a run
 * back in `pending` on its way to a resume still holds the previous attempt's hash, which
 * must not keep serving that attempt's leftover processes.
 */
const CREDENTIAL_RUN_STATUSES = new Set(['running']);

/** Parse the git credential path using the same identity rules as URL registration. */
export function parseGitCredentialPath(pathStr: string): GitHubRepository | null {
  return parseOwnerRepo(pathStr.endsWith('.git') ? pathStr.slice(0, -4) : pathStr);
}

type HolderProject = { project: GitHubTokenProject } | { refused: string };

/**
 * The project whose token reach a credential's holder has, or why it has none: the engine has
 * `engineProject`, a run or a chat turn its own project while it lasts, whatever the request
 * names.
 */
async function credentialProject(
  credential: GitCredential | null,
  engineProject: GitHubRepository,
  deps: GitCredentialHandlerDeps
): Promise<HolderProject> {
  if (!credential) return { refused: 'no_credential' };
  if (credential.holder === ENGINE_GIT_CREDENTIAL_HOLDER)
    return gitCredentialMatches(credential.secret, deps.engineCredentialHash)
      ? { project: { kind: 'repository', ...engineProject } }
      : { refused: 'wrong_secret' };
  return isTurnHolder(credential.holder)
    ? await turnProject(credential, deps)
    : await runProject(credential, deps);
}

async function turnProject(
  credential: GitCredential,
  deps: GitCredentialHandlerDeps
): Promise<HolderProject> {
  const turn = await deps.readTurn(credential.holder);
  if (!turn) return { refused: 'turn_ended' };
  if (!gitCredentialMatches(credential.secret, turn.credentialHash))
    return { refused: 'wrong_secret' };
  return turn.project ? { project: turn.project } : { refused: 'no_github_project' };
}

async function runProject(
  credential: GitCredential,
  deps: GitCredentialHandlerDeps
): Promise<HolderProject> {
  // Run ids are UUIDs; anything else names no run and must not reach a uuid column.
  if (!RUN_ID_PATTERN.test(credential.holder)) return { refused: 'unknown_run' };
  const run = await deps.readRun(credential.holder);
  const hash = run?.metadata[GIT_CREDENTIAL_HASH_METADATA_KEY];
  if (!run || typeof hash !== 'string') return { refused: 'unknown_run' };
  if (!gitCredentialMatches(credential.secret, hash)) return { refused: 'wrong_secret' };
  if (!CREDENTIAL_RUN_STATUSES.has(run.status)) return { refused: 'run_ended' };
  return run.project ? { project: run.project } : { refused: 'no_github_project' };
}

/** Answer 403, logging who asked for what and why; never the credential. */
function refuse(
  reason: string,
  requested: GitHubRepository,
  holder: string | undefined,
  outsideReach?: { project: string }
): Response {
  // Only a holder Archon could have issued is logged: anything else may be a mistyped secret.
  const named =
    holder &&
    (holder === ENGINE_GIT_CREDENTIAL_HOLDER || isTurnHolder(holder) || RUN_ID_PATTERN.test(holder))
      ? holder
      : undefined;
  getLog().warn(
    { reason, holder: named, requested: `${requested.owner}/${requested.repo}` },
    'git_credential.refused'
  );
  return answer(
    outsideReach
      ? { error: 'credential refused', refused: 'outside_reach', project: outsideReach.project }
      : { error: 'credential refused' },
    403
  );
}

const answer = (body: GitCredentialAnswer, status = 200): Response =>
  Response.json(body, { status });

/** The source's request handler: `POST /git-credential`, anything else 404. */
export function createGitCredentialHandler(
  deps: GitCredentialHandlerDeps
): (req: Request) => Promise<Response> {
  return async req => {
    if (req.method !== 'POST' || new URL(req.url).pathname !== GIT_CREDENTIAL_PATH) {
      return new Response(null, { status: 404 });
    }
    try {
      const raw: unknown = await req.json().catch(() => null);
      const parseResult = gitCredentialRequestSchema.safeParse(raw);
      // A token goes only to the configured GitHub host, over its scheme and port.
      if (
        !parseResult.success ||
        `${parseResult.data.protocol}://${parseResult.data.host}`.toLowerCase() !==
          deps.github.webUrl
      ) {
        return answer({ error: 'unsupported host' }, 400);
      }
      const requested = parseGitCredentialPath(parseResult.data.path ?? '');
      if (!requested) return answer({ error: 'unparseable path' }, 400);
      const { project } = parseResult.data;
      const engineProject = project === undefined ? requested : parseGitCredentialPath(project);
      if (!engineProject) return answer({ error: 'unparseable project' }, 400);
      const credential = parseGitCredential(parseResult.data.credential ?? '');
      const holder = await credentialProject(credential, engineProject, deps);
      if ('refused' in holder) return refuse(holder.refused, requested, credential?.holder);
      try {
        return answer({ token: await deps.getProjectToken(holder.project, requested) });
      } catch (err) {
        if (err instanceof OutsideTokenReachError) {
          // The caller holds a credential of this project, so naming its key tells it nothing
          // new; the helper turns it into the remedy (list the repository under that key).
          return refuse('outside_reach', requested, credential?.holder, { project: err.project });
        }
        throw err;
      }
    } catch (err) {
      // ERROR (not WARN): this is a live credential-vending failure. If we
      // can't issue a token, every workflow `git push` and `gh` call against
      // that repo will start failing — operators need this surfaced loudly.
      getLog().error({ err }, 'git_credential.resolve_failed');
      return answer({ error: 'resolution failed' }, 500);
    }
  };
}

/** Where the source reads runs and projects: the store of the host whose runs it serves. */
export interface GitCredentialRunStore {
  getWorkflowRun(
    id: string
  ): Promise<Pick<WorkflowRun, 'status' | 'metadata' | 'codebase_id'> | null>;
  getCodebase: IWorkflowStore['getCodebase'];
}

/** A codebase's GitHub project, or null when it names none the source can serve. */
async function projectOfCodebase(
  store: Pick<GitCredentialRunStore, 'getCodebase'>,
  codebaseId: string | null,
  holder: string
): Promise<GitHubTokenProject | null> {
  const codebase = codebaseId ? await store.getCodebase(codebaseId) : null;
  if (!codebase) return null;
  try {
    return githubAppProject(codebase);
  } catch (err) {
    // The remote is on the GitHub host but names no owner/repo, so there is no project
    // to reach. The error never carries the remote, which may embed a credential.
    getLog().warn({ err, holder, codebaseId }, 'git_credential.project_unreadable');
    return null;
  }
}

/** A run as the source checks it: its status, metadata and GitHub project. */
function gitCredentialRunReader(
  store: GitCredentialRunStore
): (runId: string) => Promise<GitCredentialRun | null> {
  return async runId => {
    const run = await store.getWorkflowRun(runId);
    if (!run) return null;
    const project = await projectOfCodebase(store, run.codebase_id, runId);
    return { status: run.status, metadata: run.metadata, project };
  };
}

/** A chat turn as the source checks it, while this process answers it. */
function gitCredentialTurnReader(
  store: GitCredentialRunStore
): (holder: string) => Promise<GitCredentialTurn | null> {
  return async holder => {
    const turn = heldTurn(holder);
    if (!turn) return null;
    const project = await projectOfCodebase(store, turn.codebaseId, holder);
    return { credentialHash: turn.credentialHash, project };
  };
}

export interface GitCredentialSource {
  port: number;
  stop(): void;
}

/**
 * Start this process's git credential source and publish it to the processes it starts:
 * install the helper script, mint the engine credential (new at each start, its hash kept
 * only in memory, its value in `ARCHON_GIT_CREDENTIAL` for this process's own git; no node or
 * provider process inherits it: a run brings its own, `run-credential-env.ts`, and a chat turn
 * its own, `turn-github-access.ts`), bind 127.0.0.1 on an OS-chosen port
 * and publish that port in `ARCHON_GIT_CREDENTIAL_PORT`. Runs are read through `store`, the
 * store the runs this process executes write their credential binding to.
 */
export function startGitCredentialSource(
  provider: Pick<IGitHubAppAuthProvider, 'getProjectToken'>,
  store: GitCredentialRunStore
): GitCredentialSource {
  installCredentialHelperScript();
  const engine = newGitCredential(ENGINE_GIT_CREDENTIAL_HOLDER);
  const handler = createGitCredentialHandler({
    getProjectToken: (project, requested) => provider.getProjectToken(project, requested),
    github: resolveGitHubHost(),
    readRun: gitCredentialRunReader(store),
    readTurn: gitCredentialTurnReader(store),
    engineCredentialHash: hashGitCredentialSecret(engine.secret),
  });
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: handler });
  const { port } = server;
  // Bun reports no port only for a unix socket, which this source never binds.
  if (port === undefined) throw new Error('Git credential source is listening without a TCP port');
  process.env[GIT_CREDENTIAL_ENV_KEY] = formatGitCredential(engine);
  process.env[GIT_CREDENTIAL_PORT_ENV] = String(port);
  getLog().info({ port }, 'git_credential.source_listening');
  return {
    port,
    stop: (): void => {
      void server.stop(true);
    },
  };
}
