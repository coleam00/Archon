/**
 * The running Archon version. In a compiled binary it is embedded via `@archon/paths`
 * build-time constants (substituted by `scripts/compile-archon.ts`); from source it is read
 * from package.json. Loads nothing of core, so a command that needs only this stays cheap.
 */
import { readFile } from 'fs/promises';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { BUNDLED_IS_BINARY, BUNDLED_VERSION } from '@archon/paths';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

interface PackageJson {
  name: string;
  version: string;
}

/**
 * Get version for development mode (reads package.json)
 */
async function getDevVersion(): Promise<{ name: string; version: string }> {
  // Read root package.json (monorepo version), not the CLI package's own
  const pkgPath = join(SCRIPT_DIR, '../../../../package.json');

  let content: string;
  try {
    content = await readFile(pkgPath, 'utf-8');
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      throw new Error('Failed to read version: package.json not found (bad installation?)');
    } else if (err.code === 'EACCES') {
      throw new Error('Failed to read version: permission denied reading package.json');
    }
    throw new Error(`Failed to read version: ${err.message}`);
  }

  let pkg: PackageJson;
  try {
    pkg = JSON.parse(content) as PackageJson;
  } catch (_error) {
    throw new Error('Failed to read version: package.json is malformed');
  }

  return { name: pkg.name, version: pkg.version };
}

/** The running Archon version: embedded in a binary, read from package.json from source. */
export async function getArchonVersion(): Promise<string> {
  return BUNDLED_IS_BINARY ? BUNDLED_VERSION : (await getDevVersion()).version;
}
