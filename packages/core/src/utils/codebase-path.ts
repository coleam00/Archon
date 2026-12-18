import { stat } from 'node:fs/promises';
import * as hostPath from 'node:path';
import type { PlatformPath } from 'node:path';
import { operatorDeclarations } from '../operations/operator-declarations';
import { quoteCommandArg } from '../utils/command-args';

/**
 * How an operator is told to move a project to another checkout path: the `projectMove`
 * operation, by its name and input keys, with the CLI spelling beside it. Every refusal and
 * warning that offers a move names it through here.
 */
export function moveProjectRemedy(project = '<id|name>', path = '<absolute-path>'): string {
  const { name, cli } = operatorDeclarations.projectMove;
  return (
    `${name} with project ${quoteCommandArg(project)} and path ${quoteCommandArg(path)} ` +
    `(on the CLI: \`archon ${cli.command.join(' ')} --project ${quoteCommandArg(project)} --path ${quoteCommandArg(path)}\`)`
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

/**
 * What is wrong with a stored checkout as it stands now, or null when it can be used: a path
 * that is not absolute (`defaultCwdProblem`), or a directory that no longer exists. Only ENOENT
 * counts as missing; any other failure to read the path is thrown, not reported as missing.
 */
export async function storedCheckoutProblem(
  defaultCwd: string,
  project: string
): Promise<string | null> {
  const invalid = defaultCwdProblem(defaultCwd, project);
  if (invalid) return invalid.message;
  try {
    await stat(defaultCwd);
    return null;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return missingCheckoutMessage(project, defaultCwd);
    throw error;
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
