/**
 * Version command - displays version info
 *
 * The commit comes from `readArchonCommit`, which names Archon's own commit, never the
 * caller's working directory; the line is omitted when no commit is known.
 */
import { readArchonCommit } from '@archon/git/archon-commit';
import { BUNDLED_IS_BINARY } from '@archon/paths';
import { getDatabaseType } from '@archon/core';
import { getArchonVersion } from '../utils/archon-version';

export async function versionCommand(): Promise<void> {
  const version = await getArchonVersion();
  const commit = await readArchonCommit();

  const platform = process.platform;
  const arch = process.arch;
  const dbType = getDatabaseType();
  const buildType = BUNDLED_IS_BINARY ? 'binary' : 'source (bun)';

  console.log(`Archon CLI v${version}`);
  console.log(`  Platform: ${platform}-${arch}`);
  console.log(`  Build: ${buildType}`);
  console.log(`  Database: ${dbType}`);
  if (commit) console.log(`  Git commit: ${commit.sha}`);
}
