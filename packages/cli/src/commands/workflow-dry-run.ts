import { isAbsolute, join } from 'node:path';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import type { WorkflowConfig } from '@archon/workflows/deps';
import {
  applyResolvedRunModelOverrides,
  resolveRunModelOverrides,
  type ResolvedAiProfile,
  type RunModelOverrides,
} from '@archon/workflows/model-validation';
import { buildBaseAiProfile } from '@archon/workflows/base-ai-profile';
import { applyRunEnvironment, nodesNeedingUserAiPrefs } from '@archon/workflows/run-preflight';
import { applyWorkflowRunConfigLayer } from '@archon/workflows/run-config';
import { resolveCodebaseForPath } from '@archon/core/services/codebase-checkout-resolver';
import type {
  WorkflowRunConfigInput,
  WorkflowRunConfigLayer,
} from '@archon/workflows/schemas/run-config';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import { resolveTopLevelInputs } from '@archon/workflows/utils/workflow-requirements';
import { liveSourceRoots, workflowSourceConfigFrom } from '@archon/workflows/workflow-source';
import {
  dryRunWorkflow,
  formatDryRunTrace,
  loadDryRunStubs,
  writeDryRunStubScaffold,
} from '@archon/workflows/dry-run';
import { readCliUserAiPrefs } from '../utils/cli-user-ai-prefs';
import { writeJsonLine, writeStdout } from '../utils/stdout';
import type { WorkflowRunOptions } from './workflow-shared';
import { readSuppliedInputs } from './workflow-run-admission';

export async function resolveDryRunEnvironment(
  host: WorkflowHost,
  cwd: string,
  fileConfig: WorkflowConfig,
  layer?: WorkflowRunConfigLayer
): Promise<WorkflowConfig> {
  const { codebase } = await resolveCodebaseForPath(cwd, host.records.codebases);
  const dbEnvVars = codebase ? await host.deps.store.getCodebaseEnvVars(codebase.id) : {};
  return applyRunEnvironment(fileConfig, dbEnvVars, layer);
}

function resolveStubPath(cwd: string, path: string | undefined): string | undefined {
  return path ? (isAbsolute(path) ? path : join(cwd, path)) : undefined;
}

/** Flags a dry run refuses, checked before it reads anything. */
function assertDryRunFlags(options: WorkflowRunOptions): void {
  const incompatible = [
    ['--branch', options.branchName !== undefined],
    ['--from/--from-branch', options.fromBranch !== undefined],
    ['--base', options.baseBranch !== undefined],
    ['--no-worktree', options.noWorktree === true],
    ['--folder', options.folder === true],
    ['--container', options.container === true],
    ['--detach', options.detach === true],
  ] as const;
  const incompatibleFlag = incompatible.find(([, present]) => present)?.[0];
  if (incompatibleFlag) {
    throw new Error(`--dry-run cannot be combined with ${incompatibleFlag}.`);
  }
  if (options.stubsInitPath !== undefined && options.stubsPath !== undefined) {
    throw new Error('--stubs-init cannot be combined with --stubs.');
  }
  if (options.stubsInitPath !== undefined && options.defaultStubs) {
    throw new Error('--stubs-init cannot be combined with --default-stubs.');
  }
}

/** The AI profile a real run would build, refused where that run's preparation refuses it. */
async function buildDryRunAiProfile(
  host: WorkflowHost,
  workflow: ResolvedWorkflow,
  { fileConfig, config }: { fileConfig: WorkflowConfig; config: WorkflowConfig },
  runConfig: WorkflowRunConfigInput | undefined,
  modelOverrides: RunModelOverrides | undefined
): Promise<ResolvedAiProfile> {
  const base = buildBaseAiProfile(await readCliUserAiPrefs(host), fileConfig, runConfig?.layer);
  const aiProfile = applyResolvedRunModelOverrides(
    base,
    resolveRunModelOverrides(host.deps.providers, base, modelOverrides)
  );
  if (nodesNeedingUserAiPrefs(workflow, config, aiProfile).length > 0) {
    throw aiProfile.userPrefsError;
  }
  return aiProfile;
}

/** `workflow run --dry-run`: trace the workflow through the simulator. No run is created. */
export async function runDryRun(
  host: WorkflowHost,
  workflow: ResolvedWorkflow,
  cwd: string,
  userMessage: string,
  options: WorkflowRunOptions,
  runConfig: WorkflowRunConfigInput | undefined,
  modelOverrides: RunModelOverrides | undefined,
  /** The composed definitions a real run would capture, when they are base plus local. */
  definitionsRoot?: string
): Promise<void> {
  assertDryRunFlags(options);

  // The IDENTICAL invocation gate a real run passes through (#2610): parse
  // `--input name=value`, validate against the declared `inputs:` contract, and fail
  // with the same errors (undeclared key, missing required) before any trace output.
  // Only the supplied entries travel; the simulator layers pack settings and declared
  // defaults under them through `resolveRunStartInputs`, the merge a real run starts with.
  const dryRunInputs = resolveTopLevelInputs(workflow, await readSuppliedInputs(options));

  // Relative stub paths resolve from `--cwd`, as the CLI reference states. They are the
  // operator's dry-run inputs, not part of the workflow's source, so `--workflow-source`
  // must not silently move where they are read from or written to.
  const stubsPath = resolveStubPath(cwd, options.stubsPath);
  const stubsInitPath = resolveStubPath(cwd, options.stubsInitPath);
  if (stubsInitPath !== undefined) {
    const scaffold = await writeDryRunStubScaffold(workflow, stubsInitPath);
    const nodeCount = Object.keys(scaffold).length;
    if (options.json) {
      await writeJsonLine({ workflow: workflow.name, stubsPath: stubsInitPath, nodeCount });
    } else {
      await writeStdout(
        `Created dry-run stub scaffold for ${workflow.name}: ${stubsInitPath} (${String(nodeCount)} nodes)\n`
      );
    }
    return;
  }
  const stubs = await loadDryRunStubs(stubsPath);
  // The install's config + AI profile are what make the per-node provider/model report
  // match a real run — tier keywords and `@alias` refs resolve through the same profile
  // the executor builds.
  //
  // NOT wrapped in a catch: `loadConfig` returns defaults when there is no config file,
  // so a throw means a malformed or unreadable one. Reporting against fabricated
  // defaults would hand the user a clean-looking trace of a run that cannot happen —
  // the same fail-fast reasoning the folder project's container-policy load spells out.
  // The target workspace, never the authoring root: `--exec-code` runs real bash and
  // script nodes, and running them in the checkout the workflow was merely READ from
  // would mutate the author's tree instead of the one they aimed the dry run at.
  // Read where a real run reads it: its definitions when they are base plus local.
  const dryRunFileConfig = await host.deps.loadConfig(definitionsRoot ?? cwd);
  const dryRunConfig = options.execCode
    ? await resolveDryRunEnvironment(host, cwd, dryRunFileConfig, runConfig?.layer)
    : applyWorkflowRunConfigLayer(dryRunFileConfig, runConfig?.layer);
  // Source text (commands, named scripts, `$PACK_DIR`) and the source's own settings
  // (`commands.folder`, `defaults.loadDefaultCommands`) come from where the workflow was
  // discovered, as a real run's capture reads them (`prepareWorkflowSource`). Not caught:
  // a malformed source config fails here for the same reason as above.
  const sourceRoot = options.discoveryCwd ?? definitionsRoot ?? cwd;
  const sourceFileConfig =
    sourceRoot === (definitionsRoot ?? cwd)
      ? dryRunFileConfig
      : await host.deps.loadConfig(sourceRoot);
  const sourceRoots = liveSourceRoots(sourceRoot, workflowSourceConfigFrom(sourceFileConfig));
  const aiProfile = await buildDryRunAiProfile(
    host,
    workflow,
    { fileConfig: dryRunFileConfig, config: dryRunConfig },
    runConfig,
    modelOverrides
  );
  const result = await dryRunWorkflow({
    workflow,
    userMessage,
    cwd,
    sourceRoots,
    stubs,
    ...(dryRunInputs ? { inputs: dryRunInputs } : {}),
    execCode: options.execCode,
    defaultStubs: options.defaultStubs,
    pauseAtGates: options.pauseAtGates,
    config: dryRunConfig,
    aiProfile,
  });
  if (options.json) {
    await writeJsonLine(result);
  } else {
    await writeStdout(`${formatDryRunTrace(result)}\n`);
  }
  if (result.outcome === 'failed') {
    // Same filter `checkFixture` applies: a stub an `all_done` join tolerated
    // never blocked anything, so naming it as a cause of this failure points
    // the reader at the wrong node (#2869).
    const blockingMissingStubs = result.missingStubs.filter(
      nodeId => !result.toleratedMissingStubs.includes(nodeId)
    );
    throw new Error(
      blockingMissingStubs.length > 0
        ? `Dry-run failed; missing stubs: ${blockingMissingStubs.join(', ')}`
        : 'Dry-run failed. See the trace for details.'
    );
  }
}
