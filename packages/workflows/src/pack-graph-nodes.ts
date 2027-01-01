/**
 * A workflow graph's nodes: their schema, a workflow's nodes under the step names its runs record, and
 * the bodies its fan-out includes reach. `pack-graph.ts` serves both for a pack's stages; a run's
 * graph (`GET /api/workflows/runs/{runId}/graph`) serves the nodes of the workflow the run ran.
 */
import { readComposedMeta } from './compiled-command';
import { loopBodyStepNamePrefix } from './graph-plan';
import { z } from 'zod';
import type { PackGraph, Stage } from './pack-graph';
import { nodeDisplaySchema } from './schemas/display';
import { isComposeFanOutNode, isLoopGroupNode } from './schemas/node-guards';
import { nodeTypeName, workflowNodeKindSchema } from './node-type-name';

/** A node of a pack graph's stage or fan-out body, or of a run's workflow. */
export const packGraphNodeSchema = z.object({
  /** The id the engine runs the node under: `<include>__<id>` for an included node. */
  id: z.string(),
  /** The node's kind (`nodeTypeName`): a bash step is `bash`, a gate `approval`, a halt `cancel`. */
  kind: workflowNodeKindSchema,
  dependsOn: z.array(z.string()),
  /**
   * The loop group whose body the node is in, by that group's id here; null at the top of
   * the stage. A body node's `id` and `dependsOn` are step names, `<group>.<body id>`, the
   * names its runs are recorded under.
   */
  loopGroup: z.string().nullable(),
  /** The include blocks the node came from, outermost first; empty when the stage authored it. */
  blocks: z.array(z.object({ include: z.string(), workflow: z.string() })),
  /**
   * An `include:` with `fan_out:` stays one node, because its width is known only at run
   * time; `workflow` names its body in the graph's `fanOutBlocks`. Null for any other node.
   */
  fanOut: z.object({ workflow: z.string() }).nullable(),
  /** A loop group's authored `max_iterations`; absent for any other node. */
  maxIterations: z.number().int().positive().optional(),
  /** The node's `display:`, an included node's as its included workflow authored it. */
  display: nodeDisplaySchema.optional(),
});

type GraphNode = z.infer<typeof packGraphNodeSchema>;

/**
 * A stage's nodes, or those of the workflow a run ran, with each loop group's body after the group, recursively. Body nodes
 * take the step names the engine runs them under (`loopBodyStepNamePrefix`).
 */
export function stageNodes(stage: Pick<Stage, 'nodes'>, group: string | null = null): GraphNode[] {
  const prefix = group === null ? '' : loopBodyStepNamePrefix(group);
  return stage.nodes.flatMap(node => {
    const id = prefix + node.id;
    const graphNode: GraphNode = {
      id,
      kind: nodeTypeName(node),
      // The loader checks a body node's `depends_on` against its own body, so every one is a sibling.
      dependsOn: (node.depends_on ?? []).map(dep => prefix + dep),
      loopGroup: group,
      blocks: (readComposedMeta(node)?.boundaries ?? []).map(({ boundary }) => ({
        include: boundary.includeId,
        workflow: boundary.workflow,
      })),
      fanOut: isComposeFanOutNode(node) ? { workflow: node.include } : null,
      ...(isLoopGroupNode(node) ? { maxIterations: node.loop_group.max_iterations } : {}),
      ...(node.display === undefined ? {} : { display: node.display }),
    };
    return isLoopGroupNode(node)
      ? [graphNode, ...stageNodes({ nodes: node.loop_group.nodes }, id)]
      : [graphNode];
  });
}

/**
 * The body of every fan-out include reachable from the stages, resolved by name among
 * `workflows` as discovery resolved it, and the bodies those bodies fan out to.
 */
export function fanOutBlocks(
  stages: readonly Pick<Stage, 'nodes'>[],
  workflows: readonly Pick<Stage, 'name' | 'nodes'>[]
): PackGraph['fanOutBlocks'] {
  const blocks: PackGraph['fanOutBlocks'] = [];
  const pending = stages.flatMap(stage => stageNodes(stage));
  for (let node = pending.shift(); node !== undefined; node = pending.shift()) {
    const name = node.fanOut?.workflow;
    if (name === undefined || blocks.some(block => block.workflow === name)) continue;
    // Discovery has already qualified an installed pack's include to its own full name.
    const body = workflows.find(w => w.name === name);
    // Discovery refuses a fan-out whose target does not resolve, so this is a caller's bug.
    if (body === undefined)
      throw new Error(`Fan-out include '${name}' is not a discovered workflow`);
    const nodes = stageNodes(body);
    blocks.push({ workflow: name, nodes });
    pending.push(...nodes);
  }
  return blocks;
}
