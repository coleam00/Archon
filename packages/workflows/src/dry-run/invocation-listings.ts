import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { RUN_ARTIFACTS_ENGINE_SUBDIR } from '@archon/paths';
import { writeArtifactFile } from '../artifact-writes';
import { writeNodeArtifactsListing } from '../artifacts-index';
import type { InvocationListings } from '../invocation-listings';
import { templateToken, type TemplateToken } from '../output-ref';
import type { NodeOutput } from '../schemas';
import type { NodeOutcome } from '../schemas/node-outcomes';
import { nodeOutcomesListingSchema } from '../schemas/node-outcomes';
import { DRY_RUN_ID, simulatedNodePath, type DryRunContext } from './context';

/**
 * Executed code never reads a generated placeholder, and a listing that leaves one out is not
 * what a run would hand over. So once a reached node has a placeholder output, both files are
 * withheld. `own` is the output of a loop that is not recorded yet when its check runs.
 */
function listingsWithheld(ctx: DryRunContext, own?: NodeOutput): boolean {
  return ctx.unlistedNodes.size > 0 || (own !== undefined && ctx.generatedOutputs.has(own));
}

/** Refuses executed text that names a listing file while the files are withheld. */
export function withheldListingToken(ctx: DryRunContext, own?: NodeOutput): TemplateToken {
  return templateToken(
    String.raw`\$(?:(TYPED_ARTIFACTS_FILE|NODE_OUTCOMES_FILE)\b|\{(TYPED_ARTIFACTS_FILE|NODE_OUTCOMES_FILE)\})`,
    match => {
      if (!listingsWithheld(ctx, own)) return '';
      const unlisted =
        ctx.unlistedNodes.size > 0 ? ` (${[...ctx.unlistedNodes].sort().join(', ')})` : '';
      throw new Error(
        `$${match[1] ?? match[2]} requires an authored stub or executed output for every earlier node, not a generated placeholder${unlisted}`
      );
    }
  );
}

/** Writes the two listings executed code of node `nodeId` reads, or returns empty paths when withheld. */
export async function writeDryRunInvocationListings(
  ctx: DryRunContext,
  nodeId: string,
  own?: NodeOutput
): Promise<InvocationListings> {
  if (listingsWithheld(ctx, own)) return { typedArtifactsFile: '', nodeOutcomesFile: '' };
  const typedArtifactsFile = await writeNodeArtifactsListing(ctx.artifactsDir, DRY_RUN_ID);
  const nodeOutcomesFile = join(
    ctx.artifactsDir,
    RUN_ARTIFACTS_ENGINE_SUBDIR,
    'node-outcomes',
    `${randomUUID()}.json`
  );
  const nodes = dryRunNodeOutcomes(ctx, nodeId);
  const listing = nodeOutcomesListingSchema.parse({
    run_id: DRY_RUN_ID,
    first_failed_node: nodes.find(node => node.state === 'failed')?.node_id ?? null,
    nodes,
  });
  await writeArtifactFile(nodeOutcomesFile, JSON.stringify(listing, null, 2));
  return { typedArtifactsFile, nodeOutcomesFile };
}

/**
 * The same observation a live run hands a node: every graph node starts pending, recorded
 * outcomes replace their entry, and the invocation that reads the listing is running. Without
 * the pending entries a predicate over `$NODE_OUTCOMES_FILE` takes a different route in a
 * fixture than it does live.
 */
function dryRunNodeOutcomes(ctx: DryRunContext, nodeId: string): NodeOutcome[] {
  const nodes: NodeOutcome[] = ctx.workflow.nodes.map(node => ({
    node_id: node.id,
    state: 'pending',
  }));
  const index = new Map(nodes.map(node => [outcomeKey(node), node]));
  for (const outcome of ctx.nodeOutcomes) {
    const key = outcomeKey(outcome);
    const existing = index.get(key);
    if (existing === undefined) {
      nodes.push(outcome);
      index.set(key, outcome);
    } else {
      Object.assign(existing, outcome);
    }
  }
  const running: NodeOutcome = {
    node_id: simulatedNodePath(nodeId, ctx),
    state: 'running',
    ...(ctx.loopGroupPath.length > 0 ? { loop_group_path: [...ctx.loopGroupPath] } : {}),
  };
  const existing = index.get(outcomeKey(running));
  if (existing === undefined) nodes.push(running);
  else Object.assign(existing, running);
  return nodes;
}

function outcomeKey(outcome: Pick<NodeOutcome, 'node_id' | 'loop_group_path'>): string {
  return `${outcome.node_id}\u0000${JSON.stringify(outcome.loop_group_path ?? [])}`;
}
