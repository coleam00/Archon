/**
 * Hides this server's folders in a text about to be posted on a GitHub thread, which anyone may
 * read. Only folders this install knows are hidden, by their exact path; nothing guesses what
 * looks like a path. The rest of the path stays, so a reply still names the file.
 */
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { toError } from '@archon/core';
import { listCodebaseRegistrations } from '@archon/core/db/codebases';
import { getArchonHome, isDocker } from '@archon/paths';
import { canonicalPath } from '@archon/paths/canonical-path';
import { escapeRegExp } from '@archon/paths/regexp';
import { getLog } from './log';

/** A folder and the short name shown instead. Square brackets, because GitHub drops `<name>` as a tag. */
export type KnownFolder = readonly [path: string, name: string];

/**
 * A folder matches only as whole path segments: `/home/ann` is not hidden in `/home/anna` or
 * `backup/home/ann`. An escaped newline or a colour code also ends in a letter, but ends no path.
 */
const NOT_INSIDE_A_PATH = String.raw`(?:(?<![\p{L}\p{N}_.~])|(?<=\\[nrt]|\[[\d;]*m))`;
const SEGMENT_ENDS = String.raw`(?![\p{L}\p{N}_-]|\.[\p{L}\p{N}_])`;

/** `text` with every path under one of `folders` shortened, the longest folder first. */
export function hideFolders(
  text: string,
  folders: readonly KnownFolder[],
  pathApi: typeof posix = process.platform === 'win32' ? win32 : posix
): string {
  const windows = pathApi.sep === '\\';
  const known = folders
    .map(([path, name]) => [pathApi.join(path, '.'), name] as const)
    .filter(([path]) => pathApi.isAbsolute(path) && pathApi.dirname(path) !== path)
    .sort(([a], [b]) => b.length - a.length);
  if (known.length === 0) return text;
  // Windows writes one path with either separator, in either case, and doubles `\` inside JSON.
  const patterns = known.map(([path]) =>
    windows
      ? `(${path
          .split('\\')
          .map(segment => escapeRegExp(segment))
          .join(String.raw`[\\/]+`)})`
      : `(${escapeRegExp(path)})`
  );
  return text.replace(
    new RegExp(
      `${NOT_INSIDE_A_PATH}(?:${patterns.join('|')})${SEGMENT_ENDS}`,
      windows ? 'giu' : 'gu'
    ),
    (_match, ...groups: unknown[]) => known[groups.findIndex(group => group !== undefined)][1]
  );
}

/** Every project folder this process has read, so one stays hidden after its project is moved or removed. */
const projectFolders = new Set<string>();

/**
 * Add the folders of the registered projects. A failed read is logged and leaves the folders
 * known before: a post goes on with those, since it may be the one that says the database is down.
 */
export async function readProjectFolders(): Promise<void> {
  try {
    for (const project of await listCodebaseRegistrations())
      projectFolders.add(project.stored_default_cwd);
  } catch (err) {
    getLog().error({ err: toError(err) }, 'github.project_folders_unread');
  }
}

/** `path` as Git and the OS print it when a link is on the way, or as written when that cannot be read. */
async function realPath(path: string): Promise<string> {
  try {
    return await canonicalPath(path);
  } catch (err) {
    getLog().error({ err: toError(err), path }, 'github.known_folder_unresolved');
    return path;
  }
}

/**
 * `text` without the folders of this install: its Archon home, the home of the user it runs as
 * and its registered projects. Checkouts lie under one of these. The projects are read for each
 * post, one small query beside a GitHub request, so a project just added is hidden too.
 * The Archon home in Docker is always `/.archon`: it tells a reader nothing, and hiding it would
 * rewrite a repository's own folder in `<repoRoot>/.archon`.
 */
export async function hideServerPaths(text: string): Promise<string> {
  await readProjectFolders();
  const homes: KnownFolder[] = [[homedir(), '[home]']];
  if (!isDocker()) homes.push([getArchonHome(), '[archon-home]']);
  // Projects are stored by their real path.
  const linked = homes.map(
    async ([path, name]): Promise<KnownFolder> => [await realPath(path), name]
  );
  return hideFolders(text, [
    ...homes,
    ...(await Promise.all(linked)),
    ...[...projectFolders].map((path): KnownFolder => [path, '[project]']),
  ]);
}
