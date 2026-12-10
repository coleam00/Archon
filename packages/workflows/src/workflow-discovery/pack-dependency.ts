import type { ResolvedWorkflow, WorkflowDefinition } from '../schemas';
import { isIncludeDirective } from '../schemas';
import { readComposedMeta } from '../compiled-command';
import { execSlotSource, packSettingReads, scanEnvironmentReads } from '../exec-input-validation';
import { namesPackagedResource } from '../packaged-workflow';
import { visitNodeTemplateSlots } from '../template-walker';
import { PACK_DIR_REFERENCE } from '../workflow-variables';

const PACK_DIR_ENV = 'PACK_DIR';

/**
 * The id of the first node that reads its pack's directory: `$PACK_DIR` in a template, or
 * the `PACK_DIR` environment variable in a bash body or an inline script. A node an include
 * composed in is skipped: its `PACK_DIR` names the pack it was included from. A named
 * script's body is not read here; discovery resolves it only at include expansion.
 * Discovery's own flat-workflow refusal reads only the template form (`load-dir.ts`); this
 * wider read decides only whether a packaged workflow can be copied out of its pack.
 */
function findPackDirRead(
  nodes: readonly WorkflowDefinition['nodes'][number][]
): string | undefined {
  for (const node of nodes) {
    if (isIncludeDirective(node)) continue;
    let found = false;
    visitNodeTemplateSlots(node, slot => {
      if (readComposedMeta(slot.owner) !== undefined) return;
      if (PACK_DIR_REFERENCE.test(slot.value)) found = true;
      if (slot.surface !== 'shell' && slot.surface !== 'script') return;
      const source = execSlotSource(slot, new Map());
      if (source === undefined) return;
      const reads = scanEnvironmentReads(source.text, source.runtime, PACK_DIR_ENV);
      if (reads.some(read => read.name === PACK_DIR_ENV)) found = true;
    });
    if (found) return node.id;
  }
  return undefined;
}

/**
 * Whether a discovered packaged workflow depends on its pack: it names a command or script
 * discovery qualified to the pack, reads the pack's directory, or reads a setting the pack
 * declares. A copy outside the pack of such a workflow is a different workflow, or one
 * discovery refuses to load; one that depends on none of these runs the same anywhere.
 */
export function usesPackResources(workflow: ResolvedWorkflow): boolean {
  const pack = workflow.pack;
  if (pack === undefined) return false;
  if (namesPackagedResource(workflow.nodes)) return true;
  if (findPackDirRead(workflow.nodes) !== undefined) return true;
  // Named scripts and commands are pack-qualified, so no body is left unread here.
  const settings = Object.keys(pack.settings ?? {});
  return packSettingReads(workflow.nodes, settings, new Map(), new Map()).size > 0;
}
