/**
 * Whether a filesystem error says the path does not exist (ENOENT). Callers
 * decide what absent means and rethrow everything else.
 */
export function isMissingPathError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}
