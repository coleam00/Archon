import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { RUN_ARTIFACTS_ENGINE_SUBDIR } from '@archon/paths';
import { writeArtifactFile } from '../artifact-writes';
import { writeNodeArtifactsListing } from '../artifacts-index';
import type { InvocationListings } from '../invocation-listings';
import type { NodeArtifactLoopFrame } from '../schemas/node-artifact';
import type { NodeOutcome } from '../schemas/node-outcomes';
import { nodeOutcomesListingSchema } from '../schemas/node-outcomes';
import { DRY_RUN_ID, type DryRunContext } from './context';

export async function writeDryRunInvocationListings(
  ctx: DryRunContext,
  running?: { nodeId: string; loopGroupPath: readonly NodeArtifactLoopFrame[] }
): Promise<InvocationListings> {
  const typedArtifactsFile = await writeNodeArtifactsListing(ctx.artifactsDir, DRY_RUN_ID);
  const nodeOutcomesFile = join(
    ctx.artifactsDir,
    RUN_ARTIFACTS_ENGINE_SUBDIR,
    'node-outcomes',
    `${randomUUID()}.json`
  );
  const nodes = dryRunNodeOutcomes(ctx, running);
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
 * outcomes replace their entry, and the invocation taking the probe is running. Without
 * the pending entries a predicate over `$NODE_OUTCOMES_FILE` takes a different route in a
 * fixture than it does live.
 */
function dryRunNodeOutcomes(
  ctx: DryRunContext,
  running?: { nodeId: string; loopGroupPath: readonly NodeArtifactLoopFrame[] }
): NodeOutcome[] {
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
  if (running !== undefined) {
    const loopGroupPath = running.loopGroupPath.length > 0 ? [...running.loopGroupPath] : undefined;
    const entry: NodeOutcome = {
      node_id: [...running.loopGroupPath.map(frame => frame.groupId), running.nodeId].join('.'),
      state: 'running',
      ...(loopGroupPath === undefined ? {} : { loop_group_path: loopGroupPath }),
    };
    const key = outcomeKey(entry);
    const existing = index.get(key);
    if (existing === undefined) nodes.push(entry);
    else Object.assign(existing, entry);
  }
  return nodes;
}

function outcomeKey(outcome: Pick<NodeOutcome, 'node_id' | 'loop_group_path'>): string {
  return `${outcome.node_id}\u0000${JSON.stringify(outcome.loop_group_path ?? [])}`;
}
