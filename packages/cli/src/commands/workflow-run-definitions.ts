/**
 * Where `archon workflow dry-run` reads its definitions, and the one its name selects. See
 * `withLayeredDefinitions` for the rule.
 */
import { canonicalPath } from '@archon/paths/canonical-path';
import type { LayeredDefinitionsInput } from '@archon/core/workflows/definition-source';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { resolveCodebaseForPath } from '@archon/core/services/codebase-checkout-resolver';
import { resolveWorkflowName, suggestWorkflowNames } from '@archon/workflows/router';
import { findWorkflowLoadError, type ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import { refused } from '../utils/print-refusal';
import { loadWorkflows } from './workflow-list';
import {
  countWorkflowSources,
  emitDeprecationNotice,
  emitParseWarnings,
} from './workflow-run-preflight';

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
  const { workflows } = await discoverWorkflowsWithConfig(cwd, host.deps.loadConfig);
  const found = resolveWorkflowName(
    workflowName,
    workflows.map(entry => entry.workflow)
  );
  return found?.worktree?.enabled === false;
}

/** The workflow `name` selects among the definitions at `root`. Refuses a name that selects none. */
export async function findDryRunWorkflow(
  root: string,
  name: string,
  { quiet, json }: { quiet?: boolean; json?: boolean }
): Promise<ResolvedWorkflow> {
  const { workflows, errors } = await loadWorkflows(root);
  if (!json && !quiet) {
    const counts = countWorkflowSources(workflows);
    console.log(
      `Discovery: root=${root} workflows=${String(workflows.length)} ` +
        `bundled=${String(counts.bundled)} global=${String(counts.global)} ` +
        `project=${String(counts.project)} installed=${String(counts.installed)}`
    );
  }
  const unknown = (message: string): Error =>
    refused('workflow dry-run', { code: 'unknown_workflow', message });
  if (workflows.length === 0 && errors.length === 0)
    throw unknown('No workflows found in .archon/workflows/');

  const definitions = workflows.map(entry => entry.workflow);
  const workflow = resolveWorkflowName(name, definitions);
  if (!workflow) {
    const loadError = findWorkflowLoadError(errors, name);
    if (loadError)
      throw new Error(
        `Workflow '${name}' failed to load: ${loadError.error}\n\nFix the YAML file and try again.`
      );
    const suggestions = suggestWorkflowNames(name, definitions).map(found => `  - ${found}`);
    throw unknown(
      `Workflow '${name}' not found.\n\nDid you mean:\n${suggestions.join('\n') || '  (none)'}`
    );
  }
  // On stderr, and not gated on --quiet: a dropped key can be a gate the author believes is
  // protecting the run, and --json keeps stdout for the trace.
  emitParseWarnings(
    workflows.find(entry => entry.workflow === workflow)?.parseWarnings,
    workflow.name
  );
  emitDeprecationNotice(workflow);
  return workflow;
}
