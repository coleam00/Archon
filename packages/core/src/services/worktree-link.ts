/**
 * The link between a project's worktrees and its checkout: Git keeps the checkout's path in every
 * linked worktree, so moving the folder breaks it. A project move reconnects the worktrees here.
 * `worktreeLinkFix` is the one wording of what the operator does about a broken link; an error
 * that names a fix takes it from there, mostly through `explainWorktreeLink`.
 */
import {
  GitFailure,
  toRepoPath,
  toWorktreePath,
  verifyWorktreeOwnership,
  type RepoPath,
  type WorktreePath,
} from '@archon/git';
import { listWorktreePaths, reconnectWorktree } from '@archon/git/worktree-link';
import { createLogger } from '@archon/paths';
import { canonicalPath } from '@archon/paths/canonical-path';
import { shellWord } from '@archon/paths/shell-word';
import { z } from 'zod';
import type { Codebase } from '../schemas/codebase';
import { moveProjectRemedy } from '../utils/codebase-path';
import type { IWorkflowHostStore } from '../workflows/host-store';
import { checkoutExists } from './cleanup/checkout-presence';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('services.worktree-link');
  return cachedLog;
}

export type LinkedProject = Pick<Codebase, 'id' | 'default_cwd'>;

/** A worktree a move left as it was, and why, with what the operator does about it. */
export const unlinkedWorktreeSchema = z.object({ path: z.string(), reason: z.string() });

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `message` ended with one period, so that the fix can follow it. */
function sentence(message: string): string {
  return `${message.trim().replace(/\.$/, '')}.`;
}

/** What the operator does about a worktree that `verifyWorktreeOwnership` refused with `failure`. */
export function worktreeLinkFix(
  failure: GitFailure,
  worktree: string,
  project: LinkedProject
): string {
  switch (failure.kind) {
    case 'different_clone':
      return `The worktree still works with that clone. To use it in this project, move the project back there: ${moveProjectRemedy(project.id)}.`;
    case 'repository_gone':
      return `Move the project to the folder its repository is in now, also when the project already has that path; the move reconnects its worktrees: ${moveProjectRemedy(project.id)}.`;
    case 'not_repository':
    case 'adoption_refused':
      return `If the worktree's own .git file is missing or damaged, run \`git worktree repair ${shellWord(worktree)}\` in the checkout the worktree belongs to. That also links every other worktree this checkout lists to it, so do not run it in a copy of that checkout.`;
    default:
      return 'Whether the link is broken is not known. Resolve what the message names, if anything, and try again.';
  }
}

/** Git could not read a worktree because its link to a repository is broken. */
export class WorktreeUnlinkedError extends Error {
  constructor(
    cause: unknown,
    readonly failure: GitFailure,
    fix: string
  ) {
    super(`${sentence(messageOf(cause))} The worktree's link to its repository is broken. ${fix}`, {
      cause,
    });
    this.name = 'WorktreeUnlinkedError';
  }
}

/**
 * The error to report when Git could not read `worktree`: a `WorktreeUnlinkedError` that adds how
 * to mend the link when a broken link is what is wrong, and otherwise `error` itself. A worktree
 * that works with another clone has a link, and one that is not on disk has none to mend, so the
 * failure was something else.
 */
export async function explainWorktreeLink(
  error: unknown,
  worktree: WorktreePath,
  project: LinkedProject
): Promise<unknown> {
  try {
    if (!(await checkoutExists(worktree))) return error;
    await verifyWorktreeOwnership(worktree, toRepoPath(project.default_cwd));
  } catch (failure) {
    if (
      failure instanceof GitFailure &&
      failure.kind !== 'ownership_unverified' &&
      failure.kind !== 'different_clone'
    )
      return new WorktreeUnlinkedError(error, failure, worktreeLinkFix(failure, worktree, project));
  }
  return error;
}

/**
 * The worktrees a move to `destination` looks at, each once: all that Archon records for the
 * project, so that the move reports one whose folder is not where the record says, and of the
 * others the destination's Git lists those that are on disk. One whose path cannot be read stays
 * in, so that the move reports it too.
 */
export async function projectWorktreePaths(
  isolation: Pick<IWorkflowHostStore['isolation'], 'listByCodebase'>,
  codebaseId: string,
  destination: RepoPath
): Promise<WorktreePath[]> {
  const recorded = (await isolation.listByCodebase(codebaseId))
    .filter(env => env.provider === 'worktree')
    .map(env => ({ path: env.working_path, recorded: true }));
  const listed = (await listWorktreePaths(destination)).map(path => ({ path, recorded: false }));
  const found = new Set<string>();
  for (const { path, recorded: isRecorded } of [...recorded, ...listed]) {
    try {
      const canonical = await canonicalPath(path);
      if (isRecorded || (await checkoutExists(canonical))) found.add(canonical);
    } catch (err) {
      getLog().warn({ err, path }, 'project.worktree_path_unreadable');
      found.add(path);
    }
  }
  found.delete(destination);
  return [...found].map(toWorktreePath);
}

/**
 * Reconnect each of `worktrees` to the project's checkout where its own repository is gone
 * (`reconnectWorktree`). One that does not end up linked is returned with the reason, and never
 * stops the others. Each list is absent when it is empty.
 */
export async function reconnectProjectWorktrees(
  worktrees: readonly WorktreePath[],
  project: LinkedProject
): Promise<{
  reconnectedWorktrees?: string[];
  unlinkedWorktrees?: z.infer<typeof unlinkedWorktreeSchema>[];
}> {
  const reconnected: string[] = [];
  const unlinked: z.infer<typeof unlinkedWorktreeSchema>[] = [];
  for (const path of worktrees) {
    try {
      if (!(await checkoutExists(path))) {
        unlinked.push({ path, reason: missingFolderReason(project) });
        continue;
      }
      const outcome = await reconnectWorktree(path, toRepoPath(project.default_cwd));
      if (outcome === 'reconnected') reconnected.push(path);
    } catch (err) {
      getLog().warn({ err, path, project: project.id }, 'project.worktree_not_reconnected');
      unlinked.push({ path, reason: notReconnectedReason(err, path, project) });
    }
  }
  return {
    ...(reconnected.length > 0 ? { reconnectedWorktrees: reconnected } : {}),
    ...(unlinked.length > 0 ? { unlinkedWorktrees: unlinked } : {}),
  };
}

/** Git's repair is no fix here: Archon would still have the old path, and refuse the branch. */
function missingFolderReason(project: LinkedProject): string {
  return `Nothing is at this path, where Archon has the worktree. If its folder moved too, put it back at this path, then repeat the move: ${moveProjectRemedy(project.id, project.default_cwd)}. If the folder was deleted, there is nothing to reconnect.`;
}

function notReconnectedReason(error: unknown, path: string, project: LinkedProject): string {
  const message = sentence(messageOf(error));
  if (!(error instanceof GitFailure))
    return `${message} Resolve that, then repeat the move to the same path.`;
  // The move just asked this checkout, so the fix is another one, not the same move again.
  if (error.kind === 'repository_gone')
    return `${message} Its files stay where they are. If its repository is now in another folder, move the project there: ${moveProjectRemedy(project.id)}.`;
  return `${message} ${worktreeLinkFix(error, path, project)}`;
}
