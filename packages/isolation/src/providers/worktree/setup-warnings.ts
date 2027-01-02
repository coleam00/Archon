/**
 * What the operator reads when a new worktree goes without an entry of
 * `worktree.copyFiles` or `worktree.linkFiles`, or is cut from a clone that holds work of its
 * own. The text reaches public threads, so it never holds a server path: no error message, no
 * checkout path, and no entry that could itself be one.
 */

import { tellOperator } from '@archon/paths/operator-warning';
import { isAbsolute } from 'path';

import { readLocalWork } from '@archon/git';
import type { LocalWork, RepoPath } from '@archon/git';
import type { CopyProblem } from '../../worktree-copy';
import type { LinkProblem } from '../../worktree-link';
import { getLog } from './shared';

export function linkWarning(problem: LinkProblem, linkFiles: readonly string[]): string {
  const name = entryName('linkFiles', problem, linkFiles);
  const notLinked = `${name} was not linked into this run's worktree`;
  switch (problem.kind) {
    case 'outside_root':
      return `${notLinked}: it must be a relative path that stays inside the repository.`;
    case 'path_taken':
      return `${notLinked}: something already exists at that path in the worktree.`;
    case 'link_failed':
      return `${notLinked}: creating the link failed${withCode(problem.code)}.`;
    case 'not_ignored':
      return problem.linkRemains
        ? linkRemains(name, 'git does not ignore it')
        : `${notLinked}: git does not ignore it. Ignore it without a trailing slash, in a .gitignore ` +
            'committed on the branch the worktree starts from, and pushed if there is a remote.';
    case 'ignore_check_failed':
      return problem.linkRemains
        ? linkRemains(name, 'git could not say whether it is ignored')
        : `${notLinked}: git could not say whether it is ignored, so the link was removed.`;
  }
}

export function copyWarning(problem: CopyProblem, copyFiles: readonly string[]): string {
  const notCopied = `${entryName('copyFiles', problem, copyFiles)} was not copied into this run's worktree`;
  switch (problem.kind) {
    case 'outside_root':
      return `${notCopied}: it must be a relative path that stays inside the repository.`;
    case 'copy_failed':
      return `${notCopied}: the copy failed${withCode(problem.code)}.`;
  }
}

/**
 * What to tell the operator about work a clone Archon manages still holds: new worktrees are
 * cut from the remote, so nobody else would see it. A failed read must not fail the start.
 */
export async function localWorkWarnings(repoPath: RepoPath): Promise<string[]> {
  try {
    const warning = localWorkWarning(await readLocalWork(repoPath));
    return warning === undefined ? [] : [warning];
  } catch (err) {
    getLog().warn({ err: err as Error, repoPath }, 'worktree.local_work_read_failed');
    tellOperator(
      `Whether ${repoPath} holds unpushed work could not be checked: ${(err as Error).message}`
    );
    return [];
  }
}

/** Undefined for a clone with nothing that only it has. */
function localWorkWarning(work: LocalWork): string | undefined {
  const { branch, head, commits, uncommitted } = work;
  if (commits === 0 && !uncommitted) return undefined;
  const where = `${branch === null ? 'detached HEAD' : `branch \`${branch}\``} at ${head}`;
  const held = [
    ...(commits === 0
      ? []
      : [
          commits === 1
            ? '1 commit on no remote branch'
            : `${String(commits)} commits on no remote branch`,
        ]),
    ...(uncommitted ? ['uncommitted changes to tracked files'] : []),
  ].join(' and ');
  return (
    `The clone Archon keeps of this project still holds ${held} (${where}). ` +
    '`archon project list` shows where the clone is. ' +
    `${uncommitted ? 'Commit and push' : 'Push'} the work to share it.`
  );
}

function linkRemains(name: string, reason: string): string {
  return (
    `${name} is still linked into this run's worktree, but ${reason} and the link could not be ` +
    'removed. Delete the link, not the folder it points to, before it is committed.'
  );
}

/** By position when the value could be a server path, as `validateWorktreeConfig` does. */
function entryName(
  list: 'copyFiles' | 'linkFiles',
  { entry, kind }: LinkProblem | CopyProblem,
  configured: readonly string[]
): string {
  return kind === 'outside_root' || isAbsolute(entry)
    ? `worktree.${list}.${configured.indexOf(entry)}`
    : `\`${entry}\` from worktree.${list}`;
}

function withCode(code: string | undefined): string {
  return code === undefined ? '' : ` (${code})`;
}
