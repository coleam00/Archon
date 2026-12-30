/**
 * Bundled pack records for source builds, read from the indexed pack tree at import.
 *
 * A compiled binary gets embedded literals instead: `scripts/compile-archon.ts` substitutes
 * the source `scripts/generate-bundled-defaults.ts` renders for this module at compile time,
 * as it does for `@archon/paths` `bundled-build.ts`, and never writes it to the checkout.
 */
import { fileURLToPath } from 'node:url';
import { collectInstalledBundleSources, readBundleRecords } from './bundle-inventory';

// Resolved beside this module rather than through `@archon/paths`: it is the tree the
// binary build embeds, and tests redirect the live bundled root independently.
const records = await readBundleRecords(
  (await collectInstalledBundleSources(
    fileURLToPath(new URL('../../../../.archon/workflows', import.meta.url))
  )) ?? []
);

export const BUNDLED_COMMANDS = records.commands;
export const BUNDLED_WORKFLOWS = records.workflows;
export const BUNDLED_WORKFLOW_PATHS = records.workflowPaths;
export const BUNDLED_WORKFLOW_OWNERS = records.workflowOwners;
export const BUNDLED_SCRIPT_PACKS = records.scriptPacks;
