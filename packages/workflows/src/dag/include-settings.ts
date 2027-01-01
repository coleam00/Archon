import type { DagNode } from '../schemas';
import type { JsonValue } from '../output-ref';
import { readComposedMeta } from '../compiled-command';
import { packSettingValue } from '../pack-setting-value';
import { formatIncludeBoundaryId } from '../skip-cause';
import { resolveWorkflowValue, type ShellInputContext } from './references';

/**
 * Hold the values that `node`'s includes give to settings of their blocks' packs, and that load
 * could not know (`ComposedBlockBoundary.settings`), to the settings' types. The executor and the
 * dry run call it once the node is to run, and before its own `when:`, which may read the value.
 *
 * @param isChecked false for a value that is let through: every one of a run that was accepted
 *   before this rule (`checksSettings`), and one the dry run made up.
 * @throws when a value has the wrong type, or cannot be resolved.
 */
export function assertIncludeSettings(
  node: DagNode,
  ctx: ShellInputContext,
  isChecked: (value: JsonValue) => boolean
): void {
  for (const { boundary, settings = {} } of readComposedMeta(node)?.boundaries ?? []) {
    for (const [name, { value, spec }] of Object.entries(settings)) {
      if (!isChecked(value)) continue;
      const checked = packSettingValue(
        spec,
        resolveWorkflowValue(node.id, name, value, ctx, false)
      );
      if ('error' in checked)
        throw new Error(
          `Include '${formatIncludeBoundaryId(boundary.includeId)}' (workflow '${boundary.workflow}'): input '${name}' ${checked.error}`
        );
    }
  }
}
