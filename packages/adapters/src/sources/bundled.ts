import type { BundledSourcePlugins } from '@archon/core/workflows/source-plugins';

/**
 * The source plugins Archon carries, named in an owned source file by these
 * `module` values. The imports are static strings, so `bun build --compile` puts each plugin
 * in the binary, and an install needs no separate module that could fall behind an upgrade.
 */
export const bundledSourcePlugins: BundledSourcePlugins = {
  'archon:github': () => import('../forge/github/source-plugin'),
  'archon:standard-webhooks': () => import('./standard-webhooks/source-plugin'),
};
