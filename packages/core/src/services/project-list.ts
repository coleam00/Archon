/** The one read of which projects the install has; every listing of them serves it. */
import { tellOperator } from '@archon/paths/operator-warning';
import { isDeepStrictEqual } from 'node:util';
import { createLogger } from '@archon/paths';
import type { Codebase } from '../schemas/codebase';
import { storedCheckoutProblem, type StoredCheckoutProblem } from '../utils/codebase-path';
import type { IWorkflowHostStore } from '../workflows/host-store';
import type { RemoteAliases } from './project-registration-identity';
import { readRemoteIdentities, remoteOwners, type RemoteIdentities } from './registration-remote';
import { installRemoteAliases } from './remote-aliases';

export interface ListedProject {
  codebase: Codebase;
  /** The project that stands for this one's remote; absent when none other is known to. */
  duplicateOf?: Pick<Codebase, 'id' | 'name'>;
  /** What is wrong with its checkout, and the repair; absent when it can be used. */
  problem?: StoredCheckoutProblem;
}

/**
 * Every registered project, each row as stored and in the store's order. A row that repeats
 * another's remote, or whose checkout cannot be used, is marked, never left out: this list is
 * how an operator finds the project to repair. It writes nothing.
 */
export async function listProjects(
  codebases: Pick<IWorkflowHostStore['codebases'], 'listCodebaseClaims'>
): Promise<ListedProject[]> {
  const claims = await codebases.listCodebaseClaims();
  const [owners, problems] = await Promise.all([
    standingProjects(claims),
    Promise.all(claims.map(claim => storedCheckoutProblem(claim.default_cwd, claim.name))),
  ]);
  return claims.map((codebase, index) => {
    const owner = owners.get(codebase.id);
    const problem = problems[index];
    return {
      codebase,
      ...(owner ? { duplicateOf: { id: owner.id, name: owner.name } } : {}),
      ...(problem ? { problem } : {}),
    };
  });
}

/** For each project whose remote another project stands for, that project. */
async function standingProjects(
  claims: readonly Codebase[]
): Promise<ReadonlyMap<string, Codebase>> {
  // No two can share a remote, so the forge plugins and git are not asked.
  if (claims.filter(claim => claim.kind === 'repo').length < 2) return new Map();
  let aliases: RemoteAliases;
  try {
    aliases = await installRemoteAliases(null);
  } catch (error) {
    // Without the aliases remotes cannot be compared, so no project is called a duplicate.
    createLogger('project.list').warn({ err: error }, 'project_list.remote_aliases_unavailable');
    tellOperator(
      `Duplicate projects cannot be told apart now, because a forge plugin did not answer: ${(error as Error).message}`
    );
    return new Map();
  }
  return remoteOwners(claims, await keptRemoteIdentities(claims, aliases));
}

const IDENTITIES_KEPT_MS = 60_000;

/**
 * Every console page reads this list, and the identity of a repository stored without a URL, or
 * with a local remote, takes git. `readRemoteIdentities` reads a row again when its stored fields
 * changed, so the age only bounds how late a change in a checkout's own git config is seen.
 */
let kept: { aliases: RemoteAliases; identities: RemoteIdentities; readAt: number } | undefined;

async function keptRemoteIdentities(
  claims: readonly Codebase[],
  aliases: RemoteAliases
): Promise<RemoteIdentities> {
  const now = Date.now();
  const known =
    kept && now - kept.readAt < IDENTITIES_KEPT_MS && isDeepStrictEqual(kept.aliases, aliases)
      ? kept
      : undefined;
  const identities = await readRemoteIdentities(claims, aliases, known?.identities);
  // The age counts from the last full read, so frequent reads cannot keep an identity forever.
  kept = { aliases, identities, readAt: known?.readAt ?? now };
  return identities;
}
