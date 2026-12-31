import * as hostPath from 'node:path';
import type { PlatformPath } from 'node:path';
import { shellWord } from '@archon/paths/shell-word';
import { z } from 'zod';
import { operatorDeclarations } from '../operations/operator-declarations';
import { checkoutExists } from '../services/cleanup/checkout-presence';
import { quoteCommandArg } from '../utils/command-args';

/**
 * How an operator is told to move a project to another checkout path: the `projectMove`
 * operation, by its name and input keys, with the CLI spelling beside it. Every refusal and
 * warning that offers a move names it through here. Without `path` only the CLI spelling shows a
 * placeholder; the half every surface reads says in words what to give.
 */
export function moveProjectRemedy(project = '<id|name|key>', path?: string): string {
  const { name, cli } = operatorDeclarations.projectMove;
  const destination =
    path === undefined
      ? "path set to its checkout's absolute path"
      : `path ${quoteCommandArg(path)}`;
  return (
    `${name} with project ${quoteCommandArg(project)} and ${destination} ` +
    `(on the CLI: \`archon ${cli.command.join(' ')} --project ${shellWord(project)} --path ${shellWord(path ?? '<absolute-path>')}\`)`
  );
}

export class InvalidCodebaseDefaultCwdError extends Error {
  constructor(
    public project: string,
    public defaultCwd: string
  ) {
    super(
      `Project ${quoteCommandArg(project)} has a stored default_cwd that is not absolute: ${defaultCwd}. ` +
        `Repair it by moving the project to its checkout: ${moveProjectRemedy(project)}.`
    );
    this.name = 'InvalidCodebaseDefaultCwdError';
  }
}

/**
 * What is wrong with a stored `default_cwd`, or null when it is usable. Older versions could
 * store a relative path; a reader that must keep going past such a row (listing) reports this,
 * and one that needs the path throws it through `assertAbsoluteDefaultCwd`.
 */
export function defaultCwdProblem(
  defaultCwd: string,
  project: string
): InvalidCodebaseDefaultCwdError | null {
  return hostPath.isAbsolute(defaultCwd)
    ? null
    : new InvalidCodebaseDefaultCwdError(project, defaultCwd);
}

export function assertAbsoluteDefaultCwd(defaultCwd: string, project: string): void {
  const problem = defaultCwdProblem(defaultCwd, project);
  if (problem) throw problem;
}

/** How an operator is told a registered project's checkout directory is gone, and how to repair it. */
export function missingCheckoutMessage(project: string, path: string): string {
  return `Project ${quoteCommandArg(project)} checkout is missing at ${path}. Restore that checkout, or move the project: ${moveProjectRemedy(project)}.`;
}

/** Why a stored checkout cannot be used: `kind` for a reader that acts on it, `message` for one that reads it. */
export const storedCheckoutProblemSchema = z.object({
  /**
   * `relative_path`: the stored path is not absolute; `missing_checkout`: nothing is at it;
   * `unreadable_checkout`: the system refused to say what is at it.
   */
  kind: z.enum(['relative_path', 'missing_checkout', 'unreadable_checkout']),
  /** What is wrong, with the `projectMove` that repairs it. */
  message: z.string(),
});

export type StoredCheckoutProblem = z.infer<typeof storedCheckoutProblemSchema>;

/** `defaultCwdProblem` as a result reports it, without reading the disk; null when the path is absolute. */
export function relativePathProblem(
  defaultCwd: string,
  project: string
): StoredCheckoutProblem | null {
  const invalid = defaultCwdProblem(defaultCwd, project);
  return invalid && { kind: 'relative_path', message: invalid.message };
}

/**
 * What is wrong with a stored checkout as it stands now, or null when it can be used: a path
 * that is not absolute (`relativePathProblem`), nothing at the path (`checkoutExists`, which
 * cleanup reads too), or a path that cannot be read. It never throws for the path, so one bad
 * checkout does not cost a listing its other rows.
 */
export async function storedCheckoutProblem(
  defaultCwd: string,
  project: string
): Promise<StoredCheckoutProblem | null> {
  const relative = relativePathProblem(defaultCwd, project);
  if (relative) return relative;
  try {
    return (await checkoutExists(defaultCwd))
      ? null
      : { kind: 'missing_checkout', message: missingCheckoutMessage(project, defaultCwd) };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      kind: 'unreadable_checkout',
      message: `Project ${quoteCommandArg(project)} checkout at ${defaultCwd} cannot be read: ${reason}. Make that path readable, or move the project: ${moveProjectRemedy(project)}.`,
    };
  }
}

type DefaultCwdPathApi = Pick<PlatformPath, 'normalize' | 'parse' | 'sep'>;

/**
 * The spelling `default_cwd` lookups compare. Windows spells one directory with
 * either separator and either drive-letter case, and writers have stored both,
 * so win32 normalizes separators and uppercases the drive letter. The rest of
 * the path keeps its case, because NTFS directories can be case-sensitive.
 * POSIX compares the exact string.
 */
export function defaultCwdKey(path: string, pathApi: DefaultCwdPathApi = hostPath): string {
  if (pathApi.sep === '/') return path;
  const normalized = pathApi.normalize(path);
  const isDriveRoot = pathApi.parse(normalized).root.charAt(1) === ':';
  return isDriveRoot ? normalized.charAt(0).toUpperCase() + normalized.slice(1) : normalized;
}

/** True when two `default_cwd` spellings name the same registration. */
export function isSameDefaultCwd(a: string, b: string, pathApi?: DefaultCwdPathApi): boolean {
  return defaultCwdKey(a, pathApi) === defaultCwdKey(b, pathApi);
}
