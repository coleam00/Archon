import { isAbsolute, join } from 'node:path';
import {
  loadWorkflowRunConfigFile,
  normalizeRunConfigSemantics,
  workflowRunConfigFromRun,
} from '@archon/core/config';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { prepareLaunchBase, type LaunchBase } from '@archon/core/workflows/launch-base';
import { itemAct } from '@archon/core/operations/item-act';
import {
  itemStartConfig,
  type ItemStartConfig,
  type StartItemPlace,
} from '@archon/core/workflows/start-configuration';
import type { Codebase } from '@archon/core/schemas/codebase';
import { projectKeyForCodebase } from '@archon/paths';
import type { WorkflowRunConfigInput } from '@archon/workflows/schemas/run-config';
export type { LaunchBase } from '@archon/core/workflows/launch-base';
import { cliActor } from '../utils/calling-node';
import { findLaunchCodebase } from './workflow-isolation';
import type { ContinuationDeclaration } from './workflow-run-preflight';
import { resolveRunIdArg, type WorkflowRunOptions } from './workflow-shared';

/**
 * Whether a launch is a restart replaying its run's whole recorded config: the layer
 * (`configFromRun`, set by `applyRestartLane`) and the AI configuration it ran on. It keeps
 * that run's config without making it the item's.
 */
export function replaysRestartedRun(options: WorkflowRunOptions): boolean {
  return options.restartOf !== undefined && options.configFromRun === options.restartOf;
}

/**
 * The run config a launch starts with, and the step that records it on the item when the
 * launch changes the item's config (`itemStartConfig`): the sealed layer a detached parent
 * handed its child (the parent recorded it), a config the launch names (`--config`, or
 * `--config-from-run`), else, for a fresh start on an item, the config the item carries. A
 * restart replaying its run's config records nothing. A continuation restores its own
 * recorded layer, so it takes none of these. The caller runs `record` once the launch has
 * registered its project and passed its refusals, so a dry run writes nothing.
 */
export async function resolveLaunchRunConfig(
  host: WorkflowHost,
  options: WorkflowRunOptions,
  cwd: string,
  isContinuation: boolean
): Promise<ItemStartConfig> {
  const configPath = options.configPath
    ? isAbsolute(options.configPath)
      ? options.configPath
      : join(cwd, options.configPath)
    : undefined;
  if (isContinuation && (configPath || options.configFromRun || options.detachedRunConfig)) {
    throw new Error('A continued run keeps its original run config; it takes no new one.');
  }
  if (configPath && options.configFromRun) {
    throw new Error('--config and --config-from-run are mutually exclusive.');
  }
  // A detached child always receives the layer its parent resolved, never the flag again.
  if (options.detachedRunConfig) {
    return {
      runConfig: {
        ...options.detachedRunConfig,
        layer: normalizeRunConfigSemantics(options.detachedRunConfig.layer),
      },
      record: undefined,
    };
  }
  const named = namedRunConfig(host, options, configPath);
  if (named && replaysRestartedRun(options)) return { runConfig: await named(), record: undefined };
  if (isContinuation) return { runConfig: undefined, record: undefined };
  return await itemStartConfig(
    host.deps.store,
    () => launchItemPlace(host, options, cwd),
    named ? { named } : {},
    () => itemAct(host.deps.store, cliActor(undefined, process.env), 'cli')
  );
}

/**
 * The config a launch names, read when called: `--config`, or the config the run
 * `--config-from-run` names started with. A run started without one ran on the install's
 * config alone, so naming it names an empty layer, as an empty `--config` file does.
 */
function namedRunConfig(
  host: WorkflowHost,
  options: WorkflowRunOptions,
  configPath: string | undefined
): (() => Promise<WorkflowRunConfigInput>) | undefined {
  const { configFromRun } = options;
  if (configFromRun) {
    return async () => {
      const runId = await resolveRunIdArg(host, configFromRun);
      const run = await host.deps.store.getWorkflowRun(runId);
      if (!run) throw new Error(`--config-from-run: no workflow run '${configFromRun}'.`);
      return (
        workflowRunConfigFromRun(run) ?? {
          layer: {},
          source: { kind: 'cli', label: `run ${run.id} (no run config)` },
        }
      );
    };
  }
  return configPath ? () => loadWorkflowRunConfigFile(configPath) : undefined;
}

/**
 * The item a fresh start is on, so a start keeps the config the item carries, or records the
 * one it names. The item is the one `--item` names in the start's project, else that of the
 * run `--supersedes` names, which the start inherits. The start's project comes from
 * `findLaunchCodebase`, the lookup the run row (and so the item it is written onto) takes its
 * project from, so `--project` selects the item here too. Null for an adoption, which
 * inherits the adopted run's AI configuration instead, and outside a registered project:
 * read again when the start records, after the launch registered it.
 */
async function launchItemPlace(
  host: WorkflowHost,
  options: WorkflowRunOptions,
  cwd: string
): Promise<StartItemPlace | null> {
  if (options.adoptRunId || !(options.item || options.supersedesRunId)) return null;
  const { codebase } = await findLaunchCodebase(host, cwd, options);
  // No registered project means no item yet: the launch registers it before it records.
  // (A supersession outside a registered project is refused by the run itself.)
  if (!codebase) return null;
  if (options.item) {
    const projectKey = projectKeyForCodebase(codebase, codebase.default_cwd);
    const found = await host.deps.store.getItemRuns(projectKey, options.item);
    return { projectKey, key: options.item, item: found?.item ?? null };
  }
  if (!options.supersedesRunId) return null;
  // Resolved within the launch project, as the supersession itself resolves it: a short
  // prefix passed through unresolved would find no run and silently drop the config.
  const superseded = await host.deps.store.getWorkflowRun(
    await resolveRunIdArg(host, options.supersedesRunId, undefined, 'pass-through', codebase.id)
  );
  const item = superseded?.item_id ? await host.deps.store.getItem(superseded.item_id) : null;
  return item ? { projectKey: item.projectKey, key: item.key, item } : null;
}

/**
 * The base a fresh launch is cut from and proposes against: `--base`, else the landing
 * branch of the item it starts on (`--item`, or the item of the run `--supersedes` or
 * `--adopt` continues; see `prepareLaunchBase`). Undefined leaves the base to repo config,
 * the codebase default and detection. A continuation keeps the base it recorded, so it
 * takes neither. An adoption continues the adopted run's checkout, so it is never refused
 * as in place.
 */
export async function resolveLaunchBase(
  host: WorkflowHost,
  item: string | undefined,
  admission: { isContinuation: boolean; flagBase: string | undefined; wantsIsolation: boolean },
  codebase: Codebase | null,
  declaration: ContinuationDeclaration | undefined
): Promise<LaunchBase | undefined> {
  if (admission.flagBase) return { branch: admission.flagBase, source: '--base' };
  if (admission.isContinuation || codebase === null) return undefined;
  return prepareLaunchBase(host.deps.store, codebase, {
    item,
    continuedRun:
      declaration && ('lane' in declaration ? declaration.adoptedRun : declaration.superseded),
    inPlace: !admission.wantsIsolation && !(declaration && 'lane' in declaration),
  });
}
