/**
 * `archon validate workflows`' static check of each pack's `.pack/pack.yaml` bindings, with
 * the refusals `archon pack bindings` gives.
 */
import { stat } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { canonicalPath } from '@archon/paths/canonical-path';
import { PLUGIN_MANIFEST_FILE } from '@archon/plugin-manifest';
import {
  packBindingRefusals,
  rootPackDirs,
  type PackBindingRefusal,
} from '@archon/workflows/pack-binding-rule';
import { packStages } from '@archon/workflows/pack-graph';
import { PACK_DECLARATION_PATH } from '@archon/workflows/pack-settings';
import type { WorkflowWithSource } from '@archon/workflows/schemas/workflow';
import { makeWorkflowResult } from '@archon/workflows/validator';
import type { ValidationIssue, WorkflowValidationResult } from '@archon/workflows/validator';

/**
 * Each pack whose `.pack/pack.yaml` breaks a rule of `packBindingRefusals` (a binding to a
 * workflow not listed as an entrypoint, in a pack with a manifest, or a run-ended self-start,
 * in any pack), with the refusal `archon pack bindings` gives. The packs checked are those of
 * `root`, the project or explicit source, and the pack folder at or above `pluginRoot` that
 * holds the nearest `archon-plugin.json` (a plugin kept in a repository subdirectory, which
 * discovery does not read). A pack under `root`'s workflow folder has as its stages the
 * workflows `workflowEntries` holds under its folder name (`packStages`, as `archon pack
 * bindings` reads them); `root` and the located
 * plugin folder have none, since without a manifest they are not packs to discovery. Each
 * directory is read once, so the result is the same from whatever directory of the project
 * validation runs in.
 */
export async function packBindingResults(
  root: string,
  pluginRoot: string | undefined,
  workflowEntries: readonly WorkflowWithSource[]
): Promise<WorkflowValidationResult[]> {
  const dirs = new Map<string, string | undefined>();
  for (const { dir, key } of await rootPackDirs(root)) dirs.set(await canonicalPath(dir), key);
  const located = pluginRoot === undefined ? undefined : await nearestManifestDir(pluginRoot, root);
  if (located !== undefined && !dirs.has(located)) dirs.set(located, undefined);
  const results: WorkflowValidationResult[] = [];
  for (const [dir, key] of dirs) {
    const stages =
      key === undefined ? [] : packStages(workflowEntries, key).map(entry => entry.workflow.name);
    const found = await packBindingRefusals(dir, stages, key);
    if (found !== undefined) results.push(...refusalResult(found.key, found.refusals));
  }
  return results;
}

/** One pack's refusals as a result under its declaration, or nothing when there are none. */
function refusalResult(
  key: string,
  all: readonly PackBindingRefusal[]
): WorkflowValidationResult[] {
  const issues = all.map(
    (r): ValidationIssue => ({ level: 'error', field: 'pack_bindings', ...r })
  );
  return issues.length > 0 ? [makeWorkflowResult(`${key}: ${PACK_DECLARATION_PATH}`, issues)] : [];
}

/**
 * The nearest directory at or above `from`, up to `root`, holding an `archon-plugin.json`;
 * only `from` itself when it lies outside `root`. Canonical, as the root from git is.
 */
async function nearestManifestDir(from: string, root: string): Promise<string | undefined> {
  const top = await canonicalPath(root);
  let dir = await canonicalPath(from);
  const inside = !relative(top, dir).startsWith('..');
  for (;;) {
    const present = await stat(join(dir, PLUGIN_MANIFEST_FILE)).then(
      () => true,
      () => false
    );
    if (present) return dir;
    if (!inside || dir === top || dirname(dir) === dir) return undefined;
    dir = dirname(dir);
  }
}
