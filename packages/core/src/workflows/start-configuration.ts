/**
 * The run config and model rebindings a start runs on.
 *
 * It sits beside the host's preparation rather than inside it because the decision is about
 * the start's own choices, and it is the one place that answers "which config applies" to a
 * start on an item, and whether that start records it on the item: a binding's preparation
 * and `archon workflow run` both ask it.
 */
import type { ItemAct } from '@archon/workflows/schemas/item-act';
import type { RunModelOverrides } from '@archon/workflows/schemas/model-binding';
import type { WorkflowItem, WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { WorkflowRunConfigInput } from '@archon/workflows/schemas/run-config';
import type { ResourceStartBindingIntent } from '@archon/workflows/schemas/resource-start';
import type { IWorkflowStore } from '@archon/workflows/store';
import {
  itemRunConfig,
  loadWorkflowRunConfigFile,
  sealWorkflowRunConfig,
  workflowRunConfigFromRun,
} from '../config/run-config';

/** The item a start is on: its project and key, and the item once it has been written. */
export interface StartItemPlace {
  projectKey: string;
  key: string;
  item: WorkflowItem | null;
}

export type ItemConfigStore = Pick<IWorkflowStore, 'getItemRunConfig' | 'recordItemRunConfigs'>;

/**
 * The config a start runs on, and `record`, which records it on the item when this start
 * changes the item's config. The caller runs `record` once the start goes ahead, so a dry
 * run or a refused start writes nothing.
 */
export interface ItemStartConfig {
  runConfig: WorkflowRunConfigInput | undefined;
  record: (() => Promise<void>) | undefined;
}

/**
 * The config a fresh start on an item runs on, in this order:
 * 1. a config the start names (`named`), which it records on the item: naming one is how an
 *    operator changes the item's config from a start;
 * 2. else the config recorded on the item, recorded again by nobody;
 * 3. else the config its binding declares (`declared`, `launch.configSource`), recorded on the
 *    item so the item keeps the config it started on, even when the file changes later;
 * 4. else none: the install's config.
 * A file is read only for the branch that uses it, so a config a start does not use cannot
 * fail it. `place` is read when needed: `record` reads it again, so a start that registers its
 * project after this resolves (a first start in a folder) still records on its item. With no
 * place (no registered project) nothing is read or recorded.
 */
export async function itemStartConfig(
  store: ItemConfigStore,
  place: () => Promise<StartItemPlace | null>,
  choice: {
    named?: () => Promise<WorkflowRunConfigInput>;
    declared?: () => Promise<WorkflowRunConfigInput>;
  },
  /** Who records it, resolved only when the start records. */
  act: () => Promise<ItemAct>
): Promise<ItemStartConfig> {
  const recorded = (runConfig: WorkflowRunConfigInput): ItemStartConfig => ({
    runConfig,
    record: async () => {
      const at = await place();
      if (at === null) return;
      await store.recordItemRunConfigs({
        items: [{ projectKey: at.projectKey, key: at.key }],
        config: sealWorkflowRunConfig(runConfig.layer, runConfig.source),
        ...(await act()),
      });
    },
  });
  if (choice.named) return recorded(await choice.named());
  const item = (await place())?.item;
  if (item) {
    const carried = itemRunConfig(item, await store.getItemRunConfig(item.id));
    if (carried) return { runConfig: carried, record: undefined };
  }
  if (choice.declared) return recorded(await choice.declared());
  return { runConfig: undefined, record: undefined };
}

/**
 * The run config and model rebindings a binding start runs on (`itemStartConfig`), recorded on
 * its item when the start changes the item's config: a preparation has no dry run. A fire's
 * `--config` is the config the start names, as `--config` is for `workflow run`; its `--model`
 * rebinds tiers and `@alias`es over whichever config applies and is not recorded. The binding's
 * `configSource` is written once for the install (`pack bindings --config`): a default for an
 * item that records no config yet.
 *
 * A restart (`startOverrides.restart`) replays the run it starts again instead: that run's
 * recorded config and, through `aiConfigurationRun`, the AI configuration it ran on, whatever
 * checkout the restart is handed. It records nothing on the item, which may have moved on.
 */
export async function startConfiguration(
  store: ItemConfigStore & Pick<IWorkflowStore, 'getWorkflowRun'>,
  intent: ResourceStartBindingIntent,
  place: StartItemPlace | null
): Promise<{
  runConfig: WorkflowRunConfigInput | undefined;
  models: RunModelOverrides | undefined;
  /** A restart's: the run whose AI configuration it restores, its config layer with it. */
  replay?: { aiConfigurationRun: WorkflowRun; inheritAiConfiguration: true };
}> {
  const overrides = intent.startOverrides;
  if (overrides?.restart) {
    const { runId } = overrides.restart;
    const run = await store.getWorkflowRun(runId);
    if (!run) throw new Error(`Run ${runId} is gone; nothing to restart from.`);
    const replay = { aiConfigurationRun: run, inheritAiConfiguration: true } as const;
    return { runConfig: workflowRunConfigFromRun(run), models: undefined, replay };
  }
  const fired = overrides?.config;
  const { configSource } = intent.launch;
  const { runConfig, record } = await itemStartConfig(
    store,
    async () => place,
    {
      ...(fired === undefined ? {} : { named: () => loadWorkflowRunConfigFile(fired.path) }),
      ...(configSource ? { declared: () => loadWorkflowRunConfigFile(configSource) } : {}),
    },
    // No one is named: the trigger's receipt records what caused the start.
    async () => ({ via: 'trigger', by: null, fromRun: null })
  );
  await record?.();
  return { runConfig, models: overrides?.models };
}
