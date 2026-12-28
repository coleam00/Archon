/** Best-effort discovery metadata for the last compiled Archon CLI invoked. */
import { mkdirSync, readFileSync, realpathSync } from 'fs';
import { dirname, resolve } from 'path';
import { getInstallManifestPath } from './home-paths';
import { createLogger } from './logger';
import { replaceFile } from './replace-file';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('install-manifest');
  return cachedLog;
}

export interface InstallManifest {
  binary: string;
  version: string;
}

function canonicalizeBinaryPath(binary: string): string {
  const absoluteBinary = resolve(binary);
  try {
    return realpathSync(absoluteBinary);
  } catch (err) {
    getLog().debug({ err, binary: absoluteBinary }, 'install_manifest.realpath_failed');
    return absoluteBinary;
  }
}

function readCurrentManifest(path: string): InstallManifest | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;

    const record = value as Record<string, unknown>;
    if (
      Object.keys(record).length !== 2 ||
      typeof record.binary !== 'string' ||
      typeof record.version !== 'string'
    ) {
      return null;
    }

    return { binary: record.binary, version: record.version };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') getLog().debug({ err, path }, 'install_manifest.read_failed');
    return null;
  }
}

/**
 * Record this invocation when it is a compiled binary. Source/Bun runs and all
 * filesystem failures are no-ops so discovery metadata cannot block the CLI.
 */
export function refreshCompiledInstallManifest(
  isBinary: boolean,
  binary: string,
  version: string
): void {
  if (!isBinary) return;

  let manifestPath: string | undefined;

  try {
    manifestPath = getInstallManifestPath();
    const manifest: InstallManifest = {
      binary: canonicalizeBinaryPath(binary),
      version,
    };
    const current = readCurrentManifest(manifestPath);
    if (current?.binary === manifest.binary && current.version === manifest.version) return;

    mkdirSync(dirname(manifestPath), { recursive: true });
    replaceFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  } catch (err) {
    getLog().debug({ err, manifestPath }, 'install_manifest.write_failed');
  }
}
