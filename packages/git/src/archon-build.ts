import { readFileSync } from 'fs';
import { join } from 'path';
import { BUNDLED_IS_BINARY, BUNDLED_VERSION } from '@archon/paths/bundled-build';
import { ARCHON_SOURCE_ROOT, readArchonCommit, type ArchonCommit } from './archon-commit';

/** Which Archon is running: what `archon version` prints, and what a run records of who ran it. */
export interface ArchonBuild {
  version: string;
  /** Absent when there is no commit to name (see `readArchonCommit`). */
  commit?: ArchonCommit;
}

/**
 * The running Archon's version: embedded at build time in a binary
 * (`scripts/compile-archon.ts`), the root package.json's in source.
 */
export function readArchonVersion(): string {
  if (BUNDLED_IS_BINARY) return BUNDLED_VERSION;
  let content: string;
  try {
    content = readFileSync(join(ARCHON_SOURCE_ROOT, 'package.json'), 'utf-8');
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT')
      throw new Error('Failed to read version: package.json not found (bad installation?)');
    if (err.code === 'EACCES')
      throw new Error('Failed to read version: permission denied reading package.json');
    throw new Error(`Failed to read version: ${err.message}`);
  }
  try {
    return (JSON.parse(content) as { version: string }).version;
  } catch (_error) {
    throw new Error('Failed to read version: package.json is malformed');
  }
}

/** The Archon at the source checkout, or in the binary, as it is now. */
export async function readArchonBuild(): Promise<ArchonBuild> {
  const version = readArchonVersion();
  const commit = await readArchonCommit();
  return { version, ...(commit === undefined ? {} : { commit }) };
}

let processBuild: Promise<ArchonBuild> | undefined;

/**
 * The Archon this process runs, read once. A source checkout can move under a long-lived
 * process, and a later read would name code that is not running, so a process that will
 * execute runs calls this when it starts.
 */
export function archonBuild(): Promise<ArchonBuild> {
  processBuild ??= readArchonBuild();
  return processBuild;
}
