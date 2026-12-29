/**
 * What the operator reads when a new worktree goes without an entry of
 * `worktree.copyFiles` or `worktree.linkFiles`. The text reaches public threads, so it
 * never holds a server path: no error message, no checkout path, and no entry that could
 * itself be one.
 */

import { isAbsolute } from 'path';

import type { CopyProblem } from '../../worktree-copy';
import type { LinkProblem } from '../../worktree-link';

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
