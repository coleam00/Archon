import { join, normalize, resolve, sep } from 'path';
import { isPathInside } from '@archon/paths';
import { z } from 'zod';

import type { WorktreeCreateConfig } from './types';

/** A branch, remote or path: readers use it as given, so it is trimmed here and never blank. */
const trimmedName = z.string().trim().min(1, 'must not be blank');

/**
 * The `worktree:` block of a repository's `.archon/config.yaml`. Unknown keys are dropped;
 * the config file reader reports them. `validateWorktreeConfig` adds the checks that span
 * fields or entries.
 */
export const worktreeConfigSchema = z
  .object({
    /** Commands run in each new worktree, in order. */
    postCreate: z.array(z.string().refine(value => value.trim().length > 0, 'must not be blank')),
    /** Per-command timeout in milliseconds; defaults to 300000. */
    postCreateTimeout: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    baseBranch: trimmedName,
    copyFiles: z.array(trimmedName),
    /**
     * Repo-relative git-ignored paths that each new worktree gets as a symlink to the same
     * path in the canonical repo, instead of a copy. Every worktree and the canonical
     * checkout share the linked content. A missing entry is created in the canonical repo
     * as an empty directory first.
     */
    linkFiles: z.array(trimmedName),
    /**
     * Initialize git submodules in the worktree. Defaults to enabled: a worktree with
     * uninitialized submodules is a silent broken state for monorepos. `false` opts out.
     * No-op when `.gitmodules` is absent.
     */
    initSubmodules: z.boolean(),
    /**
     * Relative path (from the repo root) where worktrees are created, as
     * `<repoRoot>/<path>/<branch>` with the `repo-local` layout. Overrides project-scoped
     * and global defaults. Must be a safe relative path: no leading `/`, no `..` segments;
     * `WorktreeProvider.getWorktreePath()` enforces that.
     * @example '.worktrees'
     */
    path: trimmedName,
    /**
     * Git remote for fetch, push and branch tracking instead of 'origin'. When omitted,
     * `getDefaultRemote()` picks 'origin', else the sole remote, else creation fails
     * listing the remotes.
     * @example 'upstream'
     */
    remote: trimmedName,
  })
  .partial();

/**
 * Throws when a copied or linked entry names the repository root, or a linked path overlaps
 * a copied one; the schema checks each field on its own.
 */
export function validateWorktreeConfig(config: WorktreeCreateConfig | null | undefined): void {
  // An entry naming the root (`.`, `./`, `a/..`) would copy or link the whole repository.
  // Names the entries by position, not by path: config errors never repeat values.
  const roots = (['copyFiles', 'linkFiles'] as const).flatMap(list =>
    (config?.[list] ?? []).flatMap((entry, index) => (namesRoot(entry) ? [`${list}.${index}`] : []))
  );
  if (roots.length > 0) {
    throw new Error(
      `worktree.${roots.join(', ')} names the repository root; list the files or directories to copy or link instead`
    );
  }

  const linkFiles = config?.linkFiles;
  if (linkFiles === undefined) return;
  // A path both copied and linked has no single meaning. Copying runs first, so a
  // copy at, inside or above a linked path puts a real directory where the link
  // belongs, and the link step then finds the destination taken: the operator
  // silently gets a copy.
  const copied = (config?.copyFiles ?? []).map(pathSegments);
  const conflicts = linkFiles.flatMap((entry, index) => {
    const linked = pathSegments(entry);
    const overlaps = copied.some(copy => startsWith(copy, linked) || startsWith(linked, copy));
    return overlaps ? [`linkFiles.${index}`] : [];
  });
  if (conflicts.length > 0) {
    throw new Error(
      `worktree.${conflicts.join(', ')} overlaps a worktree.copyFiles path (the same path, inside it or containing it); keep each path in one list`
    );
  }
}

/**
 * Stands in for the repository root, which validation does not know. Copy and link join
 * an entry to their root and refuse it unless `isPathInside` holds; an entry names the
 * root when that join lands on the root itself. Asking the same rule with the host path
 * API keeps validation and the operation in agreement (a POSIX file named `.\` is a file).
 * Whether an entry that leaves through `..` and comes back, such as `../<checkout name>`,
 * names the root depends on the real checkout name, so copy or link refuses it instead.
 */
const SOME_ROOT = resolve(sep, 'repository-root');

function namesRoot(entry: string): boolean {
  const target = join(SOME_ROOT, entry);
  return !isPathInside(SOME_ROOT, target) && isPathInside(SOME_ROOT, target, { includeRoot: true });
}

function pathSegments(entry: string): string[] {
  return normalize(entry)
    .split(/[\\/]/)
    .filter(segment => segment !== '' && segment !== '.');
}

/** Whether `path` is `prefix` or lies below it. An empty path (the repo root) matches nothing. */
function startsWith(path: string[], prefix: string[]): boolean {
  return prefix.length > 0 && prefix.every((segment, index) => path[index] === segment);
}
