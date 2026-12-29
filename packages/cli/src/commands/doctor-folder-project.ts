import { resolveCodebaseForPath } from '@archon/core/services/codebase-checkout-resolver';
import { doctorLog, fixesOf, type CheckResult } from './doctor-check';

export interface FolderProjectDeps {
  codebases: Parameters<typeof resolveCodebaseForPath>[1];
  listChildRepos: (rootPath: string) => Promise<string[]>;
}

async function loadFolderProjectDeps(): Promise<FolderProjectDeps> {
  const { createCliCommandHost } = await import('../utils/command-host');
  const { listChildRepos } = await import('@archon/git');
  // No execution context: a read-only host, as the CLI cwd gate builds.
  const host = await createCliCommandHost();
  return { codebases: host.records.codebases, listChildRepos };
}

/**
 * Report the project a run started in `cwd` would use, as `resolveCodebaseForPath`
 * (the resolver runs use) decides it: a folder project with its contained git repos,
 * or a repository root not registered yet. Skips for a registered repository project
 * or an unregistered non-git directory. A resolver error fails, because a run here
 * fails with the same error.
 */
export async function checkFolderProject(
  cwd: string = process.cwd(),
  loadDeps: () => Promise<FolderProjectDeps> = loadFolderProjectDeps
): Promise<CheckResult> {
  const label = 'Folder project';
  let deps: FolderProjectDeps;
  try {
    deps = await loadDeps();
  } catch (err) {
    doctorLog().debug({ err }, 'doctor.folder_project_module_load_failed');
    return { label, status: 'skip', message: 'unavailable (module load failed)', fixes: [] };
  }
  let resolved: Awaited<ReturnType<typeof resolveCodebaseForPath>>;
  try {
    resolved = await resolveCodebaseForPath(cwd, deps.codebases);
  } catch (err) {
    doctorLog().debug({ err, cwd }, 'doctor.folder_project_lookup_failed');
    return {
      label,
      status: 'fail',
      message: `a run here would be refused: ${err instanceof Error ? err.message : String(err)}`,
      fixes: fixesOf(err),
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
    return { label, status: 'skip', message: 'cwd is not a registered folder project', fixes: [] };
  }
  const childRepos = await deps.listChildRepos(codebase.default_cwd);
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
