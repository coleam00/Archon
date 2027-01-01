/**
 * What a CLI command holds of the workflow host: its read methods, and the named writes it may
 * still make (`cli-host-writers.ts`). A command that calls a store or records write fails
 * type-check; an operator operation goes through the operator table, and the engine running
 * in-process keeps the full host (the cli surface's engine-host modules in
 * `scripts/check-operator-surface.ts`).
 *
 * An engine-host module never returns a `WorkflowHost`, a store or `WorkflowDeps` to a
 * command module: only this module hands a command what it holds.
 */
import type { WorkflowHost, WorkflowHostRecordsReader } from '@archon/core/workflows/host-store';
import type { WorkflowStoreReader } from '@archon/workflows/store-reader';
import type { WorkflowGithubDeps } from '@archon/workflows/run-credential-env';
import type { ReadBranchPullRequests, ReadPullRequest } from '@archon/workflows/pull-request-read';
import type { ProjectCredentialEnv } from '@archon/adapters/project-forge-access';
import { cliHostWriters, type CliHostWriters } from './cli-host-writers';
import { readCallingSimulation } from './calling-node';

/** The deps only the engine's own run ends call: each writes. */
type EngineCallback =
  | 'releaseRunResources'
  | 'runEndedStarts'
  | 'runFailedStarts'
  | 'asksCheckout'
  | 'endedOffBranch'
  | 'completedRunWorktree';

/**
 * What query and operator commands read: the host with only its read methods. A full
 * `WorkflowHost` is assignable to it, so a helper shared with the engine takes this and the
 * engine passes its host unchanged.
 */
export interface CliReaders {
  deps: Omit<WorkflowHost['deps'], 'store' | EngineCallback> & { store: WorkflowStoreReader };
  records: WorkflowHostRecordsReader;
  operations: Pick<WorkflowHost['operations'], 'getWorkflowStatus'>;
  engine: Pick<WorkflowHost['engine'], 'watchAttention'>;
}

/** A command's host: the readers, and the writes a command makes outside the table. */
export type CliCommandHost = CliReaders & { writers: CliHostWriters };

/** The CLI's workflow host as a command holds it. */
export async function createCliCommandHost(): Promise<CliCommandHost> {
  // Loaded here, as every route loads it: the CLI's startup imports no core module.
  const { createCliWorkflowHost } = await import('./workflow-host');
  return commandHostOf(await createCliWorkflowHost());
}

/**
 * The host of a command a workflow node calls to act on its own run: the simulation's store when
 * a dry run executes the node, else the install's. No other place decides which store that is.
 */
export async function createNodeCommandHost(env: NodeJS.ProcessEnv): Promise<CliCommandHost> {
  const simulation = readCallingSimulation(env);
  if (simulation === undefined) return await createCliCommandHost();
  const { createFileWorkflowHost } = await import('@archon/core/workflows/file-host');
  return commandHostOf(await createFileWorkflowHost(simulation.storeRoot));
}

/**
 * The store as a reader, reading through whichever connection is open: `archon update` reads
 * it over a read-only connection before it opens the install for writes.
 */
export async function createCliStoreReader(): Promise<WorkflowStoreReader> {
  const { createWorkflowStore } = await import('@archon/core/workflows/store-adapter');
  return createWorkflowStore();
}

/**
 * What a command that reads a project's remote or forge resolves a GitHub identity with, as a
 * start does. GitHub App mode needs the host that registers the App and serves its tokens
 * (`preparesOnly`, as this process executes no run); a command gets only the lookup, never
 * that host.
 */
export async function createCliGithubDeps(): Promise<WorkflowGithubDeps> {
  const { createCliWorkflowHost } = await import('./workflow-host');
  const {
    deps: { store, githubApp, isPerUserGitHubEnabled, getUserGithubToken, getUserGithubAuthor },
  } = await createCliWorkflowHost({ forgeTrustedEnv: process.env, preparesOnly: true });
  return {
    githubApp,
    isPerUserGitHubEnabled,
    getUserGithubToken,
    getUserGithubAuthor,
    store: { getCodebase: id => store.getCodebase(id) },
  };
}

/**
 * What a command's own forge read of a project takes its credential from: the same one the
 * server gives the project's page.
 */
export async function createProjectCredentialEnv(): Promise<ProjectCredentialEnv> {
  const [deps, { projectCredentialEnv }] = await Promise.all([
    createCliGithubDeps(),
    import('@archon/adapters/project-forge-access'),
  ]);
  return projectCredentialEnv(() => deps);
}

/**
 * Reads the pull request a condition waits for, as the project (`hostPullRequestReads`). Loaded
 * and given its GitHub App only when it is read, so no other operation pays for either.
 */
export function cliPullRequestReader(forgeTrustedEnv: NodeJS.ProcessEnv): ReadPullRequest {
  return async (url, codebaseId) => {
    const { hostPullRequestReads } = await import('@archon/adapters/pull-request-reader');
    return hostPullRequestReads(createCliGithubDeps, forgeTrustedEnv, process.env)()(
      url,
      codebaseId
    );
  };
}

/**
 * How a worktree cleanup reads the pull requests of a branch, as the project
 * (`hostBranchPullRequestReads`); loaded on the first read, as `cliPullRequestReader` is. One
 * call opens one set of reads, so `archon chat` finds the plugins again for each cleanup.
 */
export function cliBranchPullRequestReads(
  forgeTrustedEnv: NodeJS.ProcessEnv
): () => ReadBranchPullRequests {
  return () => {
    let opened: Promise<ReadBranchPullRequests> | undefined;
    const open = async (): Promise<ReadBranchPullRequests> => {
      const { hostBranchPullRequestReads } = await import('@archon/adapters/pull-request-reader');
      return hostBranchPullRequestReads(createCliGithubDeps, forgeTrustedEnv, process.env)();
    };
    return async (...read) => (await (opened ??= open()))(...read);
  };
}

/** `host` as a command holds it: an engine flow that hands a command its own host. */
export function commandHostOf(host: WorkflowHost): CliCommandHost {
  return { ...host, writers: cliHostWriters(host) };
}
