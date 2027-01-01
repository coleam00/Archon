import { isAbsolute, join } from 'node:path';
import { loadWorkflowRunConfigFile } from '@archon/core/config';
import type { CliReaders } from '../utils/command-host';
import type { WorkflowConfig } from '@archon/workflows/deps';
import {
  parseRunModelAssignments,
  type ResolvedAiProfile,
  type RunModelOverrides,
} from '@archon/workflows/model-validation';
import { buildBaseAiProfile } from '@archon/workflows/base-ai-profile';
import { applyRunEnvironment, resolveDryRunAiProfile } from '@archon/workflows/run-preflight';
import { applyWorkflowRunConfigLayer } from '@archon/workflows/run-config';
import { resolveCodebaseForPath } from '@archon/core/services/codebase-checkout-resolver';
import type {
  WorkflowRunConfigInput,
  WorkflowRunConfigLayer,
} from '@archon/workflows/schemas/run-config';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import { assertInputNames } from '@archon/workflows/workflow-inputs';
import { resolveTopLevelInputs } from '@archon/workflows/utils/workflow-requirements';
import {
  frozenPackSettingsSource,
  liveSourceRoots,
  workflowSourceConfigFrom,
} from '@archon/workflows/workflow-source';
import type { PackSettingsSource, SettingFiles } from '@archon/workflows/pack-settings';
import {
  dryRunWorkflow,
  formatDryRunTrace,
  loadDryRunStubs,
  writeDryRunStubScaffold,
} from '@archon/workflows/dry-run';
import { readCliUserAiPrefs } from '../utils/cli-user-ai-prefs';
import { writeJsonLine, writeStdout } from '../utils/stdout';
import type { PlainExit } from '../utils/exit-codes';
import { worktreeSettingFiles } from '@archon/core/workflows/run-pack-settings';
import {
  DefinitionSourceError,
  withLayeredDefinitions,
  type ComposedDefinitions,
} from '@archon/core/workflows/definition-source';
import { dryRunDefinitions, findDryRunWorkflow, pinnedInPlace } from './workflow-run-definitions';

export interface DryRunOptions {
  quiet?: boolean;
  /** Print the trace as JSON. */
  json?: boolean;
  /** YAML mapping of node ids to scalar or structured simulated outputs. */
  stubsPath?: string;
  /** Write a YAML stub scaffold, omitting child-workflow nodes, and exit. */
  stubsInitPath?: string;
  /** Fill reached AI/bash/script nodes missing stubs with validated placeholders, except code under execCode. */
  defaultStubs?: boolean;
  /** Execute reached unstubbed bash/script nodes locally, even with defaultStubs; explicit stubs win. */
  execCode?: boolean;
  /** Inputs by name, read from `--input` and `--input-file` as a start's are. */
  inputs?: Readonly<Record<string, string>>;
  /** Raw repeatable `--model name=spec` mappings. */
  modelAssignments?: string[];
  /** A local YAML file supplying a sparse configuration layer. */
  configPath?: string;
}

export async function resolveDryRunEnvironment(
  host: CliReaders,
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

/** Flag combinations a dry run refuses, checked before it reads anything. */
function assertDryRunFlags(options: DryRunOptions): void {
  if (options.stubsInitPath !== undefined && options.stubsPath !== undefined) {
    throw new Error('--stubs-init cannot be combined with --stubs.');
  }
  if (options.stubsInitPath !== undefined && options.defaultStubs) {
    throw new Error('--stubs-init cannot be combined with --default-stubs.');
  }
}

/** The AI profile a real run would build, refused where that run's preparation refuses it. */
async function buildDryRunAiProfile(
  host: CliReaders,
  workflow: ResolvedWorkflow,
  { fileConfig, config }: { fileConfig: WorkflowConfig; config: WorkflowConfig },
  runConfig: WorkflowRunConfigInput | undefined,
  modelOverrides: RunModelOverrides | undefined
): Promise<ResolvedAiProfile> {
  const base = buildBaseAiProfile(await readCliUserAiPrefs(host), fileConfig, runConfig?.layer);
  return resolveDryRunAiProfile(host.deps.providers, workflow, config, base, modelOverrides);
}

/** Where a dry run reads its definitions, and its pack settings when they are a copy. */
interface DryRunDefinitions {
  root: string;
  packSettings?: PackSettingsSource;
  settingFiles?: SettingFiles;
}

/**
 * `workflow dry-run <name>`: trace the workflow through the simulator, on a host of its own. It
 * writes no run and contacts no provider.
 *
 * It reads the definitions, pack settings included, that a worktree run of the checkout would:
 * the base branch with the checkout's uncommitted changes on top, composed for the length of the
 * dry run, unless the checkout is a folder project or in no repository, or its workflow pins
 * itself in place.
 */
export async function workflowDryRunCommand(
  cwd: string,
  workflowName: string,
  userMessage: string,
  options: DryRunOptions
): Promise<PlainExit> {
  const { createCliWorkflowHost } = await import('../utils/workflow-host');
  const host = await createCliWorkflowHost();
  const previewInPlace = async (): Promise<PlainExit> => {
    const workflow = await findDryRunWorkflow(cwd, workflowName, options);
    return await runDryRun(host, workflow, cwd, userMessage, options);
  };
  const previewComposed = async (
    composed: ComposedDefinitions
  ): Promise<PlainExit | 'in-place'> => {
    const workflow = await findDryRunWorkflow(composed.root, workflowName, options);
    if (workflow.worktree?.enabled === false) return 'in-place';
    return await runDryRun(host, workflow, cwd, userMessage, options, {
      root: composed.root,
      packSettings: frozenPackSettingsSource(composed.packSettings),
      settingFiles: worktreeSettingFiles(cwd, composed.packSettings.record),
    });
  };
  const layered = await dryRunDefinitions(host, cwd);
  if (layered === undefined) return await previewInPlace();
  let outcome: PlainExit | 'in-place';
  try {
    outcome = await withLayeredDefinitions(layered, previewComposed);
  } catch (error) {
    if (
      !(error instanceof DefinitionSourceError) ||
      !(await pinnedInPlace(host, cwd, workflowName))
    )
      throw error;
    outcome = 'in-place';
  }
  return outcome === 'in-place' ? await previewInPlace() : outcome;
}

/**
 * Trace `workflow` through the simulator. Resolves to the exit code once the trace is written;
 * throws for a failure before it.
 */
async function runDryRun(
  host: CliReaders,
  workflow: ResolvedWorkflow,
  cwd: string,
  userMessage: string,
  options: DryRunOptions,
  /** Where a real run would read its definitions and settings: the checkout, or composed. */
  definitions: DryRunDefinitions = { root: cwd }
): Promise<PlainExit> {
  const { root: definitionsRoot, ...settings } = definitions;
  assertDryRunFlags(options);
  const modelOverrides = options.modelAssignments
    ? parseRunModelAssignments(options.modelAssignments)
    : undefined;
  // `--config` names a sparse layer over the install's config, as it does for a start.
  const runConfig = options.configPath
    ? await loadWorkflowRunConfigFile(options.configPath)
    : undefined;

  // The IDENTICAL invocation gate a real run passes through (#2610): refuse a name no
  // workflow can declare, validate against the declared `inputs:` contract, and fail
  // with the same errors (undeclared key, missing required) before any trace output.
  // Only the supplied entries travel; the simulator layers pack settings and declared
  // defaults under them through `resolveRunStartInputs`, the merge a real run starts with.
  assertInputNames(Object.keys(options.inputs ?? {}));
  const dryRunInputs = resolveTopLevelInputs(workflow, options.inputs, userMessage);

  // Relative stub paths resolve from the checkout root, unlike every other path flag: the
  // project gate has moved `cwd` there.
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
    return 0;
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
  // Read where a real run reads it: its definitions when they are base plus local.
  const dryRunFileConfig = await host.deps.loadConfig(definitionsRoot);
  const dryRunConfig = options.execCode
    ? await resolveDryRunEnvironment(host, cwd, dryRunFileConfig, runConfig?.layer)
    : applyWorkflowRunConfigLayer(dryRunFileConfig, runConfig?.layer);
  // Source text (commands, named scripts, `$PACK_DIR`) and the source's own settings
  // (`commands.folder`, `defaults.loadDefaultCommands`) come from where the workflow was
  // discovered, as a real run's capture reads them (`prepareWorkflowSource`).
  const sourceRoots = liveSourceRoots(definitionsRoot, workflowSourceConfigFrom(dryRunFileConfig));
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
    ...settings,
    stubs,
    ...(dryRunInputs ? { inputs: dryRunInputs } : {}),
    execCode: options.execCode,
    defaultStubs: options.defaultStubs,
    config: dryRunConfig,
    aiProfile,
  });
  if (options.json) {
    await writeJsonLine(result);
  } else {
    await writeStdout(`${formatDryRunTrace(result)}\n`);
  }
  if (result.outcome !== 'failed') return 0;
  // Under --json the trace is the whole report and already says `outcome: "failed"`;
  // throwing here would add a second document to stdout.
  if (options.json) return 1;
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
