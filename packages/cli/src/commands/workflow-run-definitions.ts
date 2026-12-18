/**
 * Where `archon workflow dry-run` reads its definitions. See `withLayeredDefinitions` for
 * the rule.
 */
import { canonicalPath } from '@archon/paths/canonical-path';
import type { LayeredDefinitionsInput } from '@archon/core/workflows/definition-source';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { resolveCodebaseForPath } from '@archon/core/services/codebase-checkout-resolver';
import { resolveWorkflowName } from '@archon/workflows/router';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';

/**
 * The base-plus-local definitions a dry run of `cwd` previews, as a worktree run of the
 * checkout would read them: the project's base branch with the checkout's uncommitted
 * changes on top. Undefined when the checkout is read as it is: a folder project, or a
 * directory in no repository.
 */
export async function dryRunDefinitions(
  host: WorkflowHost,
  cwd: string
): Promise<LayeredDefinitionsInput | undefined> {
  const checkout = await canonicalPath(cwd);
  const { codebase, repoRoot } = await resolveCodebaseForPath(checkout, host.records.codebases);
  if (codebase?.kind === 'folder' || (!codebase && !repoRoot)) return undefined;
  return {
    checkout,
    repoPath: codebase?.default_cwd ?? repoRoot ?? checkout,
    defaultBranch: codebase?.default_branch?.trim() || undefined,
    ...(codebase ? { project: { id: codebase.id, name: codebase.name } } : {}),
  };
}

/**
 * Whether the named workflow, as the checkout holds it, pins `worktree.enabled: false`.
 * Read only when the base cannot be composed: an in-place workflow reads its checkout as
 * it is, so it never needs the base, and its dry run does not fail for want of one.
 */
export async function pinnedInPlace(
  host: WorkflowHost,
  cwd: string,
  workflowName: string
): Promise<boolean> {
  const { workflows } = await discoverWorkflowsWithConfig(
    cwd,
    host.deps.loadConfig,
    host.deps.providers
  );
  const found = resolveWorkflowName(
    workflowName,
    workflows.map(entry => entry.workflow)
  );
  return found?.worktree?.enabled === false;
}
