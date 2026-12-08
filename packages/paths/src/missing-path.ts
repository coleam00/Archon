/**
 * Whether a filesystem error says the path does not exist (ENOENT). Callers
 * decide what absent means and rethrow everything else. A path that runs through
 * a regular file is ENOTDIR on POSIX, which this does not count, but Windows
 * reports it as ENOENT, so there it counts as missing.
 */
export function isMissingPathError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}
