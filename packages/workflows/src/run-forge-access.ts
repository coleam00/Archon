/**
 * The start-time refusal for a run whose pack declares `forge:` in its `.pack/pack.yaml`.
 *
 * Every fresh start path calls {@link assertRunForgeAccess} beside its credential
 * preflight, before a worktree, a slot or a node: the CLI, chat and Web dispatch, the
 * resume menu's fresh run, a trigger binding before admission, and a `workflow:` sub-run. Continuations are not
 * checked; a paused run's forge calls still refuse on their own.
 *
 * The check asks `archon forge check` through `ARCHON_CLI_COMMAND`, the same executable,
 * plugin discovery and credential reading the run's own forge calls use, so the check and
 * the run cannot disagree about which plugin serves a remote. Each check makes one read of
 * the repository with the run's credential and no write, when the plugin advertises
 * `pr.view`.
 */
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  cliForgeResponseSchema,
  type CliForgeResponse,
  type ForgeAccessRefusalKind,
  isForgeAccessRefusalKind,
  remoteWithoutCredentials,
} from '@archon/forge';
import { execFileAsync, GitFailure } from '@archon/git';
import { createLogger } from '@archon/paths';
import { archonHomeEnv } from '@archon/paths/archon-paths';
import { RUN_GITHUB_IDENTITY_HANDOFF_ENV } from '@archon/paths/github-token-env';
import { readArchonCliCommand } from '@archon/paths/cli-command';
import type { WorkflowEnvironment } from './deps';
import type { JsonValue } from './output-ref';
import { resolveRunStartValues } from './pack-settings';
import { resolveWorkflowGithubEnvironment, type WorkflowGithubDeps } from './run-credential-env';
import type { ForgeRefusalFailure } from './schemas/resource-start';
import type { RunRepositorySource } from './schemas/run-repository';
import type { ResolvedWorkflow } from './schemas/workflow';

const log = createLogger('workflow.run-forge-access');

const CHECK_TIMEOUT_MS = 30_000;

/**
 * Why a run cannot reach the forge its pack needs. The forge's own refusals pass through;
 * `no_forge_path`, `no_forge_remote` and `no_forge_repository` are the run's;
 * `check_failed` is a check that could not answer, which refuses too, because the run's
 * forge calls would fail alike.
 */
export type ForgeRequirementReason =
  | 'no_forge_path'
  | 'no_forge_remote'
  | 'no_forge_repository'
  | ForgeAccessRefusalKind
  | 'check_failed';

/** The stored failure, with `reason` narrowed to the reasons this engine produces. */
export type ForgeRequirementFailure = Readonly<
  Omit<ForgeRefusalFailure, 'reason'> & { reason: ForgeRequirementReason }
>;

export class ForgeRequirementError extends Error {
  constructor(
    workflowName: string,
    readonly packKey: string,
    readonly failures: readonly ForgeRequirementFailure[],
    /** The repository the run names, when it was checked instead of the remotes. */
    repository?: ForgeRepository
  ) {
    const where =
      repository === undefined ? '' : `Repository '${repository.host}/${repository.path}': `;
    super(
      `Workflow '${workflowName}' cannot start: pack '${packKey}' needs a forge this run cannot reach. ` +
        where +
        failures.map(describeFailure).join(' ') +
        ' No worktree was created and no AI cost was incurred.'
    );
    this.name = 'ForgeRequirementError';
  }
}

function describeFailure(failure: ForgeRequirementFailure): string {
  const where = failure.remote === undefined ? '' : `Remote '${failure.remote}': `;
  const remedy = failure.remedy === undefined ? '' : ` ${failure.remedy}`;
  return `${where}${failure.message} (${failure.reason}).${remedy}`;
}

export interface ForgeRepository {
  readonly host: string;
  readonly path: string;
}

/** The start inputs, by name, whose values name the repository a run acts on. */
export type ForgeRepositoryInputs = Readonly<Record<string, string>>;

/** What one `forge check` asks about: a remote of the checkout, or the repository the run names. */
export type ForgeCheckRequest = ({ remote: string } | { repo: ForgeRepository }) & {
  operations: readonly string[];
};

/** One `forge check` answer: `undefined` when the forge can serve the run. */
export type ForgeCheck = (
  request: ForgeCheckRequest,
  context: ForgeCliContext
) => Promise<Omit<ForgeRequirementFailure, 'remote'> | undefined>;

/** Where the run starts: its checkout, and whether it executes in a container. */
export interface RunForgeAccessSite<
  Supplied extends Readonly<Record<string, JsonValue>> | undefined =
    | Readonly<Record<string, JsonValue>>
    | undefined,
> {
  /** The project checkout the run is cut from; a worktree of it has the same remotes. */
  readonly cwd: string;
  /**
   * The checkout whose `.archon/packs/` settings the run starts with: the one its other
   * start preflights read configuration from, such as an adopted worktree. It may hold
   * settings that name a different repository than the project checkout's.
   */
  readonly settingsCwd: string;
  readonly codebaseId: string | undefined;
  readonly inContainer?: boolean;
  /**
   * The values the run is started with (`--input`, a binding's inputs, a parent's `with:`).
   * The check merges the pack's settings and the workflow's defaults under them, as the run
   * does at start, before reading the inputs that name its repository (`forge.repository`).
   */
  readonly supplied: Supplied;
}

/**
 * Refuse a fresh run whose pack declares forge needs this run cannot meet: the forge must
 * have a plugin that advertises every declared capability, a credential that resolves, and,
 * when the plugin advertises `pr.view`, accept that credential in one read of the
 * repository. The repository is the one the run's start inputs name through the pack's
 * `forge.repository`; when they name none, some remote of the checkout must pass. A run
 * whose pack declares nothing returns at once.
 *
 * @returns the inputs the run starts with: `supplied`, plus the inputs that name the
 *   repository the check judged. A run that executes in a worktree cut after this check
 *   reads its settings again from that worktree, which can name another repository, so
 *   the judged values must reach the run as supplied inputs.
 * @throws ForgeRequirementError naming each typed reason and its remedy.
 */
export async function assertRunForgeAccess<
  Supplied extends Readonly<Record<string, JsonValue>> | undefined,
>(
  deps: WorkflowGithubDeps,
  workflow: Pick<ResolvedWorkflow, 'name' | 'pack' | 'inputs'>,
  /** The run's prepared configuration, before its GitHub credential is layered. */
  prepared: { readonly config: WorkflowEnvironment; readonly executionUserId?: string },
  site: RunForgeAccessSite<Supplied>,
  check: ForgeCheck = checkThroughCli
): Promise<Supplied | ForgeRepositoryInputs> {
  const { name: workflowName, pack } = workflow;
  const needs = pack?.forge;
  if (pack === undefined || needs === undefined) return site.supplied;
  const packKey = pack.key;
  function refuse(failures: ForgeRequirementFailure[], repository?: ForgeRepository): never {
    throw new ForgeRequirementError(workflowName, packKey, failures, repository);
  }
  if (site.inContainer === true) {
    refuse([
      {
        reason: 'no_forge_path',
        message: 'a container execution has no host command to reach the forge',
        remedy: 'Run this workflow without container isolation.',
      },
    ]);
  }
  const target = await forgeTarget(workflow, needs.repository, site);
  if ('reason' in target) refuse([target]);
  const context = await runForgeCliContext(deps, prepared, site);
  if ('reason' in context) refuse([context]);
  if ('repo' in target) {
    // The run acts on this repository, so no other remote of the checkout can stand in.
    const failure = await check({ repo: target.repo, operations: needs.operations }, context);
    if (failure !== undefined) refuse([failure], target.repo);
    return { ...site.supplied, ...target.inputs };
  }
  const failures: ForgeRequirementFailure[] = [];
  for (const { name, url } of target.remotes) {
    const failure = await check({ remote: url, operations: needs.operations }, context);
    // One remote that serves the run is enough: a mirror on a host no plugin claims, or one
    // the credential cannot read, must not refuse a run its canonical remote can serve.
    if (failure === undefined) return site.supplied;
    failures.push({ remote: name, ...failure });
  }
  refuse(failures);
}

/**
 * How a start reaches `archon forge` as its run will: the same executable, the host's env
 * with the run's configured env and its GitHub credential (an App installation token, a
 * per-user token or the per-user scrub) layered on, in the project checkout. The handoff
 * keeps the CLI's env files from replacing that credential, as WORKFLOW_ID does for the
 * run's own forge calls. A host that publishes no CLI command has no forge path.
 */
export async function runForgeCliContext(
  deps: WorkflowGithubDeps,
  /** The run's prepared configuration, before its GitHub credential is layered. */
  prepared: { readonly config: WorkflowEnvironment; readonly executionUserId?: string },
  site: Pick<RunForgeAccessSite, 'cwd' | 'codebaseId'>
): Promise<ForgeCliContext | ForgeRequirementFailure> {
  const cliCommand = readArchonCliCommand();
  if (cliCommand === undefined) {
    return {
      reason: 'no_forge_path',
      message: 'this host publishes no ARCHON_CLI_COMMAND for the forge',
      remedy: 'Start the run through the archon CLI or server, which publish it.',
    };
  }
  const layered = await resolveWorkflowGithubEnvironment(
    deps,
    site.codebaseId,
    prepared.executionUserId,
    prepared.config,
    { unselectedGitHubGit: 'inherit' }
  );
  const env = { ...process.env, ...layered.envVars, [RUN_GITHUB_IDENTITY_HANDOFF_ENV]: '1' };
  return { cliCommand, env, cwd: site.cwd };
}

/**
 * What the check judges: the repository the run's inputs name, or else the checkout's
 * remotes, each URL once. A run that cannot name either is refused with the reason.
 */
async function forgeTarget(
  workflow: Pick<ResolvedWorkflow, 'pack' | 'inputs'>,
  names: { host: string; path: string } | undefined,
  site: RunForgeAccessSite
): Promise<
  | { repo: ForgeRepository; inputs: ForgeRepositoryInputs }
  | { remotes: { name: string; url: string }[] }
  | ForgeRequirementFailure
> {
  const inputs =
    names === undefined
      ? undefined
      : (await resolveRunStartValues(site.settingsCwd, workflow, site.supplied)).inputs;
  const named = namedRepository(names, inputs);
  if (named !== undefined && 'missing' in named) {
    return {
      reason: 'no_forge_repository',
      message: `the run sets input '${named.set}' but not '${named.missing}', which together name its repository`,
      remedy: `Set both ${named.set} and ${named.missing}, or neither to use the checkout's remotes.`,
    };
  }
  if (named !== undefined) return named;
  const remotes = await checkoutRemotes(site.cwd);
  if (remotes === undefined) {
    return {
      reason: 'no_forge_remote',
      message: 'the project is not a git repository',
      remedy: 'Run the workflow in a git checkout whose remote names the forge repository.',
    };
  }
  if (remotes.length === 0) {
    return {
      reason: 'no_forge_remote',
      message: 'the checkout has no git remote',
      remedy: 'Add a remote that names the forge repository, e.g. `git remote add origin <url>`.',
    };
  }
  const seen = new Set<string>();
  const distinct = remotes.filter(({ url }) => {
    if (seen.has(url)) return false;
    seen.add(url);
    return true;
  });
  return { remotes: distinct };
}

/**
 * Where the run's repository comes from, for its exec nodes (`ARCHON_RUN_REPOSITORY`): the
 * repository the inputs it executes with name through the pack's `forge.repository`, else
 * the project's registered repository URL without its credentials, else none. The
 * checkout's remotes are not read: the registered URL is the one the run's GitHub App
 * credential is minted for. Inputs that set only one of the two names name nothing here;
 * refusing them is the start check's, and a continuation is not checked again.
 */
export function runRepositorySource(
  workflow: Pick<ResolvedWorkflow, 'pack'>,
  inputs: Readonly<Record<string, JsonValue>> | undefined,
  repositoryUrl: string | null
): RunRepositorySource {
  const named = namedRepository(workflow.pack?.forge?.repository, inputs);
  if (named !== undefined && 'repo' in named) return { repo: named.repo };
  // The registered URL can carry a password or token; the run's nodes see it without one.
  return repositoryUrl === null || repositoryUrl === ''
    ? null
    : { remote: remoteWithoutCredentials(repositoryUrl) };
}

/**
 * The repository the run's inputs name through the pack's `forge.repository`: both inputs
 * set, neither (the checkout's remotes decide), or only one, which names nothing and is
 * refused rather than read as neither.
 */
function namedRepository(
  names: { host: string; path: string } | undefined,
  inputs: Readonly<Record<string, JsonValue>> | undefined
):
  | { repo: ForgeRepository; inputs: ForgeRepositoryInputs }
  | { set: string; missing: string }
  | undefined {
  if (names === undefined) return undefined;
  const raw = (name: string): string => {
    const value = inputs?.[name];
    return typeof value === 'string' ? value : '';
  };
  const host = raw(names.host).trim();
  const path = raw(names.path).trim();
  if (host !== '' && path !== '') {
    return {
      repo: { host, path },
      inputs: { [names.host]: raw(names.host), [names.path]: raw(names.path) },
    };
  }
  if (host === '' && path === '') return undefined;
  return host === ''
    ? { set: names.path, missing: names.host }
    : { set: names.host, missing: names.path };
}

/**
 * The checkout's remotes with the URLs git fetches them from, after any `insteadOf`
 * rewrite, or undefined when it is not a git repository at all.
 */
async function checkoutRemotes(cwd: string): Promise<{ name: string; url: string }[] | undefined> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync('git', ['-C', cwd, 'remote'], { timeout: 10_000 }));
  } catch (error) {
    if (error instanceof GitFailure && error.kind === 'not_repository') return undefined;
    throw error;
  }
  const names = stdout
    .split(/\r?\n/)
    .map(name => name.trim())
    .filter(name => name.length > 0);
  return Promise.all(
    names.map(async name => {
      const { stdout: url } = await execFileAsync('git', ['-C', cwd, 'remote', 'get-url', name], {
        timeout: 10_000,
      });
      return { name, url: url.trim() };
    })
  );
}

/** How the engine reaches `archon forge` as a run: its command, env and directory. */
export interface ForgeCliContext {
  readonly cliCommand: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
}

/** One `archon forge` call's answer, or why there was none, without the child's output. */
export type ForgeCliAnswer = { response: CliForgeResponse } | { unanswered: string };

/**
 * Call `archon forge <subcommand>` the way the engine does: the request goes through a
 * private file, not argv, because a remote URL can carry a credential in its userinfo and
 * argv is visible to other processes. stderr is dropped, never stored or shown: the child
 * holds the remote URL and the run's credential, and its stderr is unplanned output (a
 * crash, a plugin's or git's error) that can echo either. A call still running after
 * {@link CHECK_TIMEOUT_MS} is stopped, so the call is never a node's: `archon forge` does
 * not wait out a rate limit for it. Every engine forge call goes through here, so here the
 * install's own home is laid over `env`, which carries the project's configured env.
 */
export async function forgeThroughCli(
  subcommand: string,
  request: object,
  { cliCommand, env, cwd }: ForgeCliContext
): Promise<ForgeCliAnswer> {
  const dir = await mkdtemp(join(tmpdir(), 'archon-forge-call-'));
  try {
    const dataFile = join(dir, 'request.json');
    await writeFile(dataFile, JSON.stringify(request), { mode: 0o600 });
    let child: Bun.Subprocess<'ignore', 'pipe', 'ignore'>;
    try {
      child = Bun.spawn([...cliCommand, 'forge', subcommand, '--json', '--data-file', dataFile], {
        cwd,
        // The engine calls, not a node: it gets a rate-limit refusal at once, because only a
        // node's call waits out the limit, and this one is stopped after 30 seconds.
        env: { ...env, ...archonHomeEnv(), ARCHON_NODE_EXECUTION: '' },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'ignore',
        timeout: CHECK_TIMEOUT_MS,
        windowsHide: true,
      });
    } catch (error) {
      return {
        unanswered: `archon forge ${subcommand} could not start: ${(error as Error).message}`,
      };
    }
    const [stdout] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    // `exited` reads 143 for a timeout; the child's own code and signal tell the two apart.
    return readForgeAnswer(subcommand, stdout, {
      exitCode: child.exitCode,
      signalCode: child.signalCode,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Read one `archon forge` answer from its stdout; exported for its tests. */
export function readForgeAnswer(
  subcommand: string,
  stdout: string,
  // The signal type follows Bun's own Subprocess type, so it moves when Bun moves.
  ended: { exitCode: number | null; signalCode: Bun.Subprocess['signalCode'] }
): ForgeCliAnswer {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    raw = undefined;
  }
  const answer = cliForgeResponseSchema.safeParse(raw);
  if (answer.success) return { response: answer.data };
  log.warn({ ...ended, subcommand }, 'workflow.forge_call_unanswered');
  const { exitCode, signalCode } = ended;
  if (signalCode !== null)
    return {
      unanswered: `archon forge ${subcommand} ended on ${signalCode} without an answer; a call still running after ${String(CHECK_TIMEOUT_MS / 1000)}s is stopped with SIGTERM`,
    };
  return {
    unanswered:
      stdout.trim() === ''
        ? `archon forge ${subcommand} exited ${String(exitCode)} with no output`
        : `archon forge ${subcommand} exited ${String(exitCode)} without a forge answer on stdout`,
  };
}

/** Ask `archon forge check` about one remote or repository. */
const checkThroughCli: ForgeCheck = async (request, context) =>
  forgeCheckFailure(await forgeThroughCli('check', request, context), request);

/** Read one `forge check` answer; exported for its tests. */
export function forgeCheckFailure(
  answer: ForgeCliAnswer,
  request: ForgeCheckRequest
): Omit<ForgeRequirementFailure, 'remote'> | undefined {
  if ('unanswered' in answer) {
    return {
      reason: 'check_failed',
      message: answer.unanswered,
      // A remote stays a placeholder and goes in a file, not argv: its URL can carry a
      // credential, and this remedy is stored.
      remedy:
        'repo' in request
          ? `Write \`${JSON.stringify(request)}\` to a file and run \`archon forge check --json --data-file <file>\` in the project to see what it reports.`
          : `Write \`${JSON.stringify({ remote: '<url>', operations: request.operations })}\` to a private file, with the remote's URL for <url>, and run \`archon forge check --json --data-file <file>\` in the project to see what it reports.`,
    };
  }
  const { response } = answer;
  if (response.ok) return undefined;
  const { error, unsupported, remedy } = response;
  const reason = isForgeAccessRefusalKind(error.kind) ? error.kind : 'check_failed';
  return {
    reason,
    message: error.message,
    ...(unsupported ? { unsupported } : {}),
    ...(remedy ? { remedy } : {}),
  };
}
