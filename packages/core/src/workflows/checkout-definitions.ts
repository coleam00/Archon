/**
 * What a checkout holds that its HEAD does not: the definition files uncommitted in it. A start
 * lays them on the base branch (`definition-source.ts`), and a check of the checkout as it is
 * names them (`readCheckedVersion`), by one rule. Everything here only reads the checkout.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { commitOf, execFileAsync, toRepoPath } from '@archon/git';
import type { DefinitionFiles } from '@archon/workflows/schemas/run-definitions';
import type { CheckedVersion } from '@archon/workflows/schemas/validation-result';
import {
  changedPaths,
  commitView,
  loadablePackFolder,
  PACK_SETTINGS_DIR,
  PROJECT_CONFIG_FILE,
  projectDefinitionPaths,
  worktreeView,
  type DefinitionView,
} from '@archon/workflows/workflow-source';
import { parseConfigMapping } from '../config/config-file';
import { ConfigParseError, isConfigRecord } from '../config/config-validation';

const GIT_TIMEOUT_MS = 60_000;

/** Reads only: no index refresh is written into the operator's checkout. */
async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  return stdout;
}

function nulList(stdout: string): string[] {
  return stdout.split('\0').filter(entry => entry.length > 0);
}

export async function insideGit(cwd: string): Promise<boolean> {
  try {
    return (await git(cwd, ['rev-parse', '--is-inside-work-tree'])).trim() === 'true';
  } catch {
    // Not a repository: a folder project, which runs in place on what is there.
    return false;
  }
}

/** The top of the repository `checkout` is in, and its path below it (empty at the top). */
export async function repositoryPlace(checkout: string): Promise<{ top: string; prefix: string }> {
  // One line each; the prefix line is empty at the top of the repository.
  const [top = '', prefix = ''] = (
    await git(checkout, ['rev-parse', '--show-toplevel', '--show-prefix'])
  )
    .split('\n')
    .map(line => line.trim());
  return { top, prefix };
}

/** The paths git reports ignored under `paths`, relative to `top`. */
async function ignoredFiles(top: string, paths: readonly string[]): Promise<Set<string>> {
  return new Set(
    nulList(
      await git(top, [
        'ls-files',
        '-z',
        '--others',
        '--ignored',
        '--exclude-standard',
        '--',
        ...paths,
      ])
    )
  );
}

/**
 * The files at `paths` that differ between the working tree at `top` and its HEAD, given the
 * view of each: what is uncommitted there. An added file git ignores says so.
 */
export async function uncommittedFiles(
  top: string,
  paths: readonly string[],
  committed: DefinitionView,
  worktree: DefinitionView
): Promise<DefinitionFiles> {
  const changed = changedPaths(committed, worktree);
  if (changed.length === 0) return [];
  const ignored = await ignoredFiles(top, paths);
  return changed.map(({ path, change }) => ({
    path,
    change: change === 'added' && ignored.has(path) ? 'ignored' : change,
  }));
}

/** `files`, relative to the repository's top, as paths relative to the project's root. */
export function belowPrefix(files: DefinitionFiles, prefix: string): DefinitionFiles {
  return files.map(({ path, change }) => ({ path: path.slice(prefix.length), change }));
}

/**
 * The `commands.folder` one copy of the project config names, before composition. Values
 * are checked on the composed config, so a committed fault an uncommitted copy repairs does
 * not refuse the run. A copy that is not valid YAML names no folder here, and only here: if
 * the run composes that copy, `refuseInvalidConfig` refuses the run, naming it; if the
 * other copy replaces it, that copy's folder is the one read. Any other read error throws.
 */
export async function readCommandFolder(root: string): Promise<string | undefined> {
  const path = join(root, PROJECT_CONFIG_FILE);
  let content: string;
  try {
    content = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  let commands: unknown;
  try {
    commands = parseConfigMapping(content, path, 'repo').commands;
  } catch (error) {
    if (error instanceof ConfigParseError) return undefined;
    throw error;
  }
  const folder = isConfigRecord(commands) ? commands.folder : undefined;
  return typeof folder === 'string' ? folder : undefined;
}

/**
 * Which version of a project's files a reader of `checkout` as it is now sees: its commit, and
 * the definition files uncommitted there, by the rule a start takes its local layer by. Nothing
 * is fetched or written. What cannot be told is said in `problem` and never thrown: the reader
 * has its answer either way.
 */
export async function readCheckedVersion(checkout: string): Promise<CheckedVersion> {
  if (!(await insideGit(checkout))) return { checkout, commit: null, uncommitted: null };
  let commit: string | null = null;
  try {
    commit = (await commitOf(toRepoPath(checkout), 'HEAD')) ?? null;
    if (commit === null) return { checkout, commit, uncommitted: null };
    if ((await loadablePackFolder(checkout)) !== null)
      return {
        checkout,
        commit,
        uncommitted: null,
        problem: 'this folder is itself a workflow pack, whose uncommitted files are not listed',
      };
    const { top, prefix } = await repositoryPlace(checkout);
    const paths = [
      ...projectDefinitionPaths([await readCommandFolder(checkout)]),
      PACK_SETTINGS_DIR,
    ].map(path => `${prefix}${path}`);
    const files = await uncommittedFiles(
      top,
      paths,
      await commitView(top, commit, paths),
      await worktreeView(top, paths)
    );
    return { checkout, commit, uncommitted: belowPrefix(files, prefix) };
  } catch (error) {
    return { checkout, commit, uncommitted: null, problem: (error as Error).message };
  }
}
