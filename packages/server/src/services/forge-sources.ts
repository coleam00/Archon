import { hostBranchPullRequestReads } from '@archon/adapters/pull-request-reader';
import { pluginRemoteAliases } from '@archon/adapters/forge-host';
import { setBranchPullRequestSource } from '@archon/core/services/branch-pull-requests';
import { setRemoteAliasSource } from '@archon/core/services/remote-aliases';
import { createWorkflowDeps } from '@archon/core/workflows/store-adapter';
import { serverForgeOptions } from './forge-options';

/** Gives core what it reads through forge plugins, which it does not import. Reads nothing yet. */
export function setServerForgeSources(): void {
  setRemoteAliasSource(pluginRemoteAliases(serverForgeOptions.plugins));
  // Not over `serverForgeOptions.plugins`, which is kept for the process: each cleanup finds
  // the plugins again, so a repaired one is used without a restart.
  setBranchPullRequestSource(hostBranchPullRequestReads(createWorkflowDeps));
}
