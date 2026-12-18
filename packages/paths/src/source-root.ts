import { dirname } from 'path';

/**
 * Root of the checkout this build runs from.
 *
 * This file is at packages/paths/src/source-root.ts, so the repo root is three levels up
 * from `import.meta.dir` (src → paths → packages → root). In Docker that is /app. It
 * imports no Archon module, so `strip-cwd-env-boot` can use it before the logger loads.
 */
export function getSourceRepoRoot(): string {
  return dirname(dirname(dirname(import.meta.dir)));
}
