import { listChildRepos } from '@archon/git';
import { resolveCodebaseForPath } from '../services/codebase-checkout-resolver';
import { doctorLog } from './check';
import type { CheckResult } from './report';

export type FolderProjectRecords = Parameters<typeof resolveCodebaseForPath>[1];

/**
 * Report the project a run started in `cwd` would use, as `resolveCodebaseForPath`
 * (the resolver runs use) decides it: a folder project with its contained git repos,
 * or a repository root not registered yet. Skips for a registered repository project
 * or an unregistered non-git directory. A resolver error fails, because a run here
 * fails with the same error.
 */
export async function checkFolderProject(
  cwd: string,
  /** The records of the store this install opens. */
  openRecords: () => Promise<FolderProjectRecords>,
  // Injected so tests need no nested repositories.
  childReposOf: (rootPath: string) => Promise<string[]> = listChildRepos
): Promise<CheckResult> {
  const label = 'Folder project';
  let codebases: FolderProjectRecords;
  try {
    codebases = await openRecords();
  } catch (err) {
    doctorLog().debug({ err }, 'doctor.folder_project_records_unavailable');
    return { label, status: 'skip', message: "the install's projects could not be opened" };
  }
  let resolved: Awaited<ReturnType<typeof resolveCodebaseForPath>>;
  try {
    resolved = await resolveCodebaseForPath(cwd, codebases);
  } catch (err) {
    doctorLog().debug({ err, cwd }, 'doctor.folder_project_lookup_failed');
    return {
      label,
      status: 'fail',
      message: `a run here would be refused: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const { codebase, repoRoot } = resolved;
  if (codebase === null && repoRoot !== null) {
    return {
      label,
      status: 'pass',
      message: `a run here will use ${repoRoot} (not registered yet)`,
    };
  }
  if (codebase?.kind !== 'folder') {
    return { label, status: 'skip', message: 'cwd is not a registered folder project' };
  }
  const childRepos = await childReposOf(codebase.default_cwd);
  const shown = childRepos.slice(0, 10);
  const remaining = childRepos.length - shown.length;
  let reposMsg: string;
  if (childRepos.length === 0) {
    reposMsg = 'no contained git repos';
  } else {
    const moreSuffix = remaining > 0 ? `, … (+${String(remaining)} more)` : '';
    reposMsg = `${String(childRepos.length)} contained repo(s): ${shown.join(', ')}${moreSuffix}`;
  }
  return {
    label,
    status: 'pass',
    message: `"${codebase.name}" (runs in place) — ${reposMsg}`,
  };
}
