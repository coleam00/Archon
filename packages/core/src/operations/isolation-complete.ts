/**
 * Completing one branch, the `isolationComplete` operation's run: find the branch's worktree
 * among every project's active environments, refuse what the completion checks find unless
 * `force`, and remove it through `removeEnvironment`. The entry, and the refusal set these
 * refusals belong to, are in `./isolation-operations`.
 */
import { toRepoPath, toWorktreePath } from '@archon/git';
import { z } from 'zod';
import { getCodebase } from '../db/codebases';
import * as isolationDb from '../db/isolation-environments';
import {
  readCompletionBlockers,
  type CompletionBlocker,
  type CompletionEnvironment,
} from '../services/cleanup/completion-checks';
import {
  readRetainedRemoteBranch,
  removeEnvironment,
  type RemoveEnvironmentResult,
} from '../services/cleanup/remove-environment';
import {
  isOwnershipUnverified,
  unverifiedCheckoutAdvice,
} from '../services/cleanup/unverified-checkout';
import { explainWorktreeLink, WorktreeUnlinkedError } from '../services/worktree-link';
import type { IsolationRefusal } from './isolation-operations';

export const completeBranchResultSchema = z.object({
  branch: z.string(),
  codebaseId: z.string(),
  workingPath: z.string(),
  /** Whether the local branch was deleted; null when deletion was not attempted. */
  branchDeleted: z.boolean().nullable(),
  /** What the removal left for the operator to inspect. */
  warnings: z.array(z.string()),
  /**
   * What the checks let through and why, such as the base or pull request that has the work,
   * and the remote branch Archon kept, when it is on the remote.
   */
  notes: z.array(z.string()),
});
export type CompleteBranchResult = z.infer<typeof completeBranchResultSchema>;

type CompletionRefusal = Exclude<IsolationRefusal, { code: 'not_permitted' | 'input_invalid' }>;
type CompleteBranchOutcome =
  { ok: true; result: CompleteBranchResult } | { ok: false; refusal: CompletionRefusal };

function refuse(refusal: CompletionRefusal): Extract<CompleteBranchOutcome, { ok: false }> {
  return { ok: false, refusal };
}

/**
 * The one active worktree environment of `branch`, over every project. A codebase that is
 * gone takes its environments with it (the foreign key cascades), so a missing codebase is a
 * branch with no environment.
 */
async function resolveCompletionEnvironment(
  branch: string
): Promise<CompletionEnvironment | Extract<CompleteBranchOutcome, { ok: false }>> {
  const matches = (await isolationDb.listActive()).filter(env => env.branch_name === branch);
  const unknown = refuse({
    code: 'unknown_branch',
    message: `No active environment has branch ${branch}`,
  });
  if (matches.length > 1)
    return refuse({
      code: 'branch_ambiguous',
      message: `Multiple active environments have branch ${branch}; refusing ambiguous deletion`,
    });
  const selected = matches[0];
  if (!selected) return unknown;
  if (selected.provider !== 'worktree')
    return refuse({
      code: 'not_a_worktree',
      message: `Branch ${branch} is a ${selected.provider} environment, not a worktree`,
    });
  const codebase = await getCodebase(selected.codebase_id);
  if (!codebase) return unknown;
  return { ...selected, codebase_default_cwd: codebase.default_cwd };
}

function blocked(branch: string, blockers: CompletionBlocker[]): CompleteBranchOutcome {
  return refuse({
    code: 'completion_blocked',
    message: [
      `Completing ${branch} is blocked:`,
      ...blockers.map(blocker => `- ${blocker.message}`),
      'Pass force to remove anyway.',
    ].join('\n'),
    blockers,
  });
}

/** A removal that is not this caller's to make, forced or not; nothing was removed. */
function notRemovable(branch: string, reason: string): CompleteBranchOutcome {
  return refuse({
    code: 'not_removable',
    message: `Branch ${branch} kept: ${reason}`,
  });
}

/** Why the provider kept a checkout it could not prove is Archon's, and what to do about it. */
async function ownershipRefusal(env: CompletionEnvironment, error: Error): Promise<string> {
  const refusal = `${error.message}; force does not override an ownership check`;
  const explained = await explainWorktreeLink(
    new Error(refusal),
    toWorktreePath(env.working_path),
    {
      id: env.codebase_id,
      default_cwd: env.codebase_default_cwd,
    }
  );
  const unlinked = explained instanceof WorktreeUnlinkedError ? explained : undefined;
  // The move mends this link, so the checkout is not one to delete by hand.
  if (unlinked?.failure.kind === 'repository_gone') return unlinked.message;
  return `${unlinked?.message ?? `${refusal}.`} ${unverifiedCheckoutAdvice(env.working_path, 'complete the branch again')}`;
}

/** What an incomplete removal already did, for the operator who retries it. */
function incompleteMessage(
  branch: string,
  workingPath: string,
  removal: RemoveEnvironmentResult
): string {
  const worktree = removal.worktreeRemoved
    ? 'its worktree was removed but the directory is not clean'
    : 'its worktree was not removed';
  const localBranch = `its local branch was ${{ true: 'deleted', false: 'not deleted', null: 'not attempted' }[String(removal.branchDeleted)]}`;
  const warnings = removal.warnings.length > 0 ? ` Warnings: ${removal.warnings.join('; ')}.` : '';
  return `Completing ${branch} did not finish: ${worktree}, and ${localBranch}. Its registration stays active. Once nothing is left at ${workingPath}, completing it again finishes the removal.${warnings}`;
}

/**
 * Complete one branch: find its worktree, refuse what the completion checks find unless
 * `force`, and remove its worktree and local branch through `removeEnvironment`. `force`
 * skips the checks and overrides uncommitted work and holders, never the ownership checks: a
 * checkout whose ownership the provider cannot prove is kept and refused `not_removable`.
 * The remote branch is never deleted; when it is on the remote, a note says so. Any other
 * removal that throws stays a throw.
 */
export async function completeBranch(input: {
  branch: string;
  force?: true;
}): Promise<CompleteBranchOutcome> {
  const { branch } = input;
  const force = input.force === true;
  const env = await resolveCompletionEnvironment(branch);
  if ('ok' in env) return env;

  const check = force ? { blockers: [], notes: [] } : await readCompletionBlockers(env);
  if (check.blockers.length > 0) return blocked(branch, check.blockers);

  let removal: RemoveEnvironmentResult;
  try {
    removal = await removeEnvironment(env, {
      discardUncommittedWork: force,
      overrideHolders: force,
      deleteLocalBranch: true,
    });
  } catch (error) {
    if (!isOwnershipUnverified(error)) throw error;
    return notRemovable(branch, await ownershipRefusal(env, error));
  }
  const { outcome } = removal;
  switch (outcome.kind) {
    case 'removed': {
      const retained = await readRetainedRemoteBranch(toRepoPath(env.codebase_default_cwd), branch);
      return {
        ok: true,
        result: {
          branch,
          codebaseId: env.codebase_id,
          workingPath: env.working_path,
          branchDeleted: removal.branchDeleted,
          warnings: removal.warnings,
          notes: retained ? [...check.notes, retained] : check.notes,
        },
      };
    }
    case 'held':
      return blocked(branch, [{ reason: 'held', message: outcome.reason }]);
    case 'refused':
      if ('work' in outcome)
        return blocked(branch, [
          { reason: 'uncommitted_work', message: `worktree ${outcome.reason}` },
        ]);
      if (outcome.reason === 'already destroyed')
        return refuse({
          code: 'unknown_branch',
          message: `Branch ${branch}'s environment is gone`,
        });
      return notRemovable(branch, outcome.reason);
    case 'incomplete':
      return refuse({
        code: 'removal_incomplete',
        message: incompleteMessage(branch, env.working_path, removal),
      });
    default: {
      const unhandled: never = outcome;
      throw new Error(`unhandled removal outcome ${JSON.stringify(unhandled)}`);
    }
  }
}
