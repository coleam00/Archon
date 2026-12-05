import { existsSync } from 'node:fs';
import { findRepoRoot } from '@archon/git';
import { canonicalizeProjectPath } from '@archon/paths';
import { loadOpenedStoreKind } from '@archon/core/config/store-selection';
import { resolveCodebaseForPath } from '@archon/core/services/codebase-checkout-resolver';
import { createCliWorkflowHost } from './workflow-host';

export async function resolveDiscoveryCwd(cwd: string): Promise<string> {
  cwd = await canonicalizeProjectPath(cwd);
  try {
    // No SQLite file means no registered project, and building the host would create the file.
    if (await sqliteFileMissing()) return (await findRepoRoot(cwd)) ?? cwd;
    const host = await createCliWorkflowHost();
    const { codebase, repoRoot } = await resolveCodebaseForPath(cwd, host.records.codebases);
    return codebase?.kind === 'folder' ? codebase.default_cwd : (repoRoot ?? cwd);
  } catch {
    // Local file operations remain available when registration storage cannot be read.
    return (await findRepoRoot(cwd)) ?? cwd;
  }
}

async function sqliteFileMissing(): Promise<boolean> {
  if ((await loadOpenedStoreKind()) !== 'sqlite') return false;
  // Loaded here so a file-store install does not load the database adapters.
  const { getSqliteDbPath } = await import('@archon/core/db/connection');
  return !existsSync(getSqliteDbPath());
}
