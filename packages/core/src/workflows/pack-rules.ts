/**
 * The registered rules that start a pack's stages in one project, each with the provider and
 * model every role of its stage runs on and the layer that set it: the `rules` of the pack
 * graph. A rule counts whatever fires it: a file in the triggers directory, one an installed
 * timer fires, or an event binding.
 *
 * Each rule is answered from what its own start reads: the definitions and project config of
 * `discoverBindingWorkflows`, its `launch.configSource` and its run-as user's AI preferences,
 * resolved by `resolveStageRoles`. Nothing is kept between reads, so a changed file changes
 * the next answer.
 */
import type { ProviderRegistry } from '@archon/provider-contract';
import type { UserAiPrefsLayer } from '@archon/workflows/base-ai-profile';
import type { PackGraph } from '@archon/workflows/pack-graph';
import { loadUserAiPrefs } from '@archon/workflows/run-preflight';
import { resolveStageRoles, type StageRule } from '@archon/workflows/stage-roles';
import { ConfigParseError, InvalidConfigError } from '../config/config-validation';
import { loadWorkflowRunConfigFile } from '../config/run-config';
import { type BindingCheck, missingCheckout } from './binding-acceptance';
import { selectStartedWorkflow } from './binding-workflow';
import { type BindingDefinitionsDeps, discoverBindingWorkflows } from './definition-source';
import { readEventStarts } from './event-files';
import { bindingProjectKey, type RunEndedStartsDependencies } from './run-ended';
import {
  type OnBindings,
  readRegisteredBindings,
  readWatchedBindings,
  type StartFile,
} from './trigger-files';

export interface PackRulesDeps
  extends BindingDefinitionsDeps,
    Pick<RunEndedStartsDependencies, 'triggersDirectory' | 'projectKeyOf'> {
  providers: ProviderRegistry;
  /** Absent on a store that holds none (`store: files`), as for its runs. */
  getUserAiPrefs?: (userId: string) => Promise<UserAiPrefsLayer>;
  /** The files installed timers fire, from a caller that can read the scheduler. */
  timerFiles?: () => Promise<readonly string[]>;
  /** Where event bindings are read from; the install's own when absent. */
  eventsDirectory?: () => string;
}

/**
 * Whether a rule launches in `project`. A start from a missing checkout is in no project
 * (`launchProjectKey`), and which one it was meant for cannot be known, so such a rule comes
 * back with the problem `trigger check` gives it, to be shown and not hidden.
 */
export async function rulePlace(
  file: StartFile,
  project: string,
  deps: Pick<PackRulesDeps, 'isKnownUser' | 'projectKeyOf'>
): Promise<'here' | 'elsewhere' | BindingCheck> {
  const missing = await missingCheckout(file, deps.isKnownUser);
  if (missing !== null) return missing;
  const launches = (await bindingProjectKey(file, deps)) ?? file.binding.launch.cwd;
  return launches === project ? 'here' : 'elsewhere';
}

/**
 * The rules of `project` that start a workflow `touches` says is the pack's. A file that does
 * not read is left out, and so is one that the readers its starts come through count as unread
 * (`on`, the read of the files with `on`, and `readWatchedBindings`), such as two files that
 * share a source. `archon trigger check` lists each with its fix.
 */
export async function readPackRules(
  on: Pick<OnBindings, 'unread'>,
  project: string,
  touches: (workflowName: string) => boolean,
  deps: PackRulesDeps
): Promise<Pick<PackGraph, 'rules' | 'timerRulesRead'>> {
  const registered = await readRegisteredBindings(
    deps.triggersDirectory(),
    (await deps.timerFiles?.()) ?? []
  );
  const watched = await readWatchedBindings(deps.triggersDirectory());
  const unread = new Set([...on.unread, ...watched.unread].map(({ file }) => file));
  const files = [
    ...registered.bindings.filter(({ file }) => !unread.has(file)),
    ...(await readEventStarts(deps.eventsDirectory?.())),
  ];
  const rules: StageRule[] = [];
  for (const file of files) {
    const { bindingId, runAsUserId, launch } = file.binding;
    if (!touches(launch.workflowName)) continue;
    const place = await rulePlace(file, project, deps);
    if (place === 'elsewhere') continue;
    rules.push({
      rule: file.pack?.binding ?? bindingId,
      file: file.file,
      starts: launch.workflowName,
      configSource: launch.configSource ?? null,
      runAsUserId,
      ...(place === 'here' ? await ruleRoles(file, deps) : { roles: [], problems: place.problems }),
    });
  }
  return { rules, timerRulesRead: deps.timerFiles !== undefined };
}

/** What the roles of the stage a rule starts resolve to, or why its start would be refused. */
async function ruleRoles(
  file: StartFile,
  deps: PackRulesDeps
): Promise<Pick<StageRule, 'roles' | 'problems'>> {
  const { launch, runAsUserId } = file.binding;
  const refused = (problems: string[]) => ({ roles: [], problems });
  let read: Awaited<ReturnType<typeof discoverBindingWorkflows>>;
  try {
    read = await discoverBindingWorkflows(file, deps);
  } catch (error) {
    // A config its definitions are read with is this rule's to fix. Anything else, such as a
    // store that cannot be read, fails the whole read.
    if (error instanceof ConfigParseError || error instanceof InvalidConfigError)
      return refused([error.message]);
    throw error;
  }
  if ('refused' in read) return refused(read.refused.problems);
  const started = selectStartedWorkflow(launch, read.discovered);
  if ('refused' in started) return refused([started.refused]);
  const userPrefs = await loadUserAiPrefs(deps, runAsUserId);
  try {
    const runConfig =
      launch.configSource === undefined
        ? undefined
        : await loadWorkflowRunConfigFile(launch.configSource);
    return {
      roles: resolveStageRoles(
        deps.providers,
        started.workflow,
        await read.config(),
        userPrefs,
        runConfig?.layer
      ),
      problems: [],
    };
  } catch (error) {
    // Only this rule's own files are read and resolved above.
    return refused([(error as Error).message]);
  }
}
