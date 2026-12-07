import { normalize } from 'path';
import { z } from 'zod';

import type { WorktreeCreateConfig } from './types';

/**
 * The `worktree:` block of a repository's `.archon/config.yaml`. Unknown keys are dropped;
 * the config file reader reports them. `validateWorktreeConfig` adds the checks that span
 * fields or entries.
 */
const nonBlank = z.string().refine(value => value.trim().length > 0, 'must not be blank');

export const worktreeConfigSchema = z
  .object({
    /** Commands run in each new worktree, in order. */
    postCreate: z.array(nonBlank),
    /** Per-command timeout in milliseconds; defaults to 300000. */
    postCreateTimeout: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    baseBranch: z.string(),
    copyFiles: z.array(z.string()),
    /**
     * Repo-relative git-ignored paths that each new worktree gets as a symlink to the same
     * path in the canonical repo, instead of a copy. Every worktree and the canonical
     * checkout share the linked content. A missing entry is created in the canonical repo
     * as an empty directory first.
     */
    linkFiles: z.array(nonBlank),
    /**
     * Initialize git submodules in the worktree. Defaults to enabled: a worktree with
     * uninitialized submodules is a silent broken state for monorepos. `false` opts out.
     * No-op when `.gitmodules` is absent.
     */
    initSubmodules: z.boolean(),
    /**
     * Relative path (from the repo root) where worktrees are created, as
     * `<repoRoot>/<path>/<branch>` with the `repo-local` layout. Overrides project-scoped
     * and global defaults. Must be a safe relative path: no leading `/`, no `..` segments,
     * non-empty after trim; `WorktreeProvider.getWorktreePath()` enforces that.
     * @example '.worktrees'
     */
    path: z.string(),
    /**
     * Git remote for fetch, push and branch tracking instead of 'origin'. When omitted,
     * `getDefaultRemote()` picks 'origin', else the sole remote, else creation fails
     * listing the remotes.
     * @example 'upstream'
     */
    remote: z.string(),
  })
  .partial();

/** Throws when a `worktree:` value would make worktree setup misbehave. */
export function validateWorktreeConfig(config: WorktreeCreateConfig | null | undefined): void {
  if (
    config?.postCreate !== undefined &&
    (!Array.isArray(config.postCreate) ||
      config.postCreate.some(command => typeof command !== 'string' || command.trim().length === 0))
  ) {
    throw new Error('worktree.postCreate must be an array of non-empty command strings');
  }
  if (
    config?.postCreateTimeout !== undefined &&
    (!Number.isSafeInteger(config.postCreateTimeout) || config.postCreateTimeout <= 0)
  ) {
    throw new Error('worktree.postCreateTimeout must be a positive safe integer in milliseconds');
  }
  const linkFiles = config?.linkFiles;
  if (linkFiles === undefined) return;
  if (
    !Array.isArray(linkFiles) ||
    linkFiles.some(entry => typeof entry !== 'string' || entry.trim().length === 0)
  ) {
    throw new Error('worktree.linkFiles must be an array of non-empty path strings');
  }
  // A path both copied and linked has no single meaning. Copying runs first, so a
  // copy at, inside or above a linked path puts a real directory where the link
  // belongs, and the link step then finds the destination taken: the operator
  // silently gets a copy.
  const copied = Array.isArray(config?.copyFiles) ? config.copyFiles.map(pathSegments) : [];
  const conflicts = linkFiles.filter(entry => {
    const linked = pathSegments(entry);
    return copied.some(copy => startsWith(copy, linked) || startsWith(linked, copy));
  });
  if (conflicts.length > 0) {
    // Names the entries by position, not by path: config errors never repeat values.
    const positions = conflicts.map(entry => `linkFiles.${linkFiles.indexOf(entry)}`).join(', ');
    throw new Error(
      `worktree.${positions} overlaps a worktree.copyFiles path (the same path, inside it or containing it); keep each path in one list`
    );
  }
}

function pathSegments(entry: unknown): string[] {
  if (typeof entry !== 'string') return [];
  return normalize(entry.trim())
    .split(/[\\/]/)
    .filter(segment => segment !== '' && segment !== '.');
}

/** Whether `path` is `prefix` or lies below it. An empty path (not a string) matches nothing. */
function startsWith(path: string[], prefix: string[]): boolean {
  return prefix.length > 0 && prefix.every((segment, index) => path[index] === segment);
}
