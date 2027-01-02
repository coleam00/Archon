/**
 * The workflow a trigger binding starts, and the inputs it starts it with. A start and
 * `archon trigger check` both choose and validate them here, so a binding a start refuses
 * is the binding the check reports, for the same reason.
 */
import { basename, dirname, join, resolve } from 'node:path';
import type { JsonValue } from '@archon/workflows/output-ref';
import {
  assertReadFileSettings,
  resolveRunStartValues,
  type PackSettingsSource,
} from '@archon/workflows/pack-settings';
import { preparedPackSettings } from '@archon/workflows/workflow-source';
import type { PreparedWorkflowSource } from '@archon/workflows/run-source';
import { resolveWorkflowName } from '@archon/workflows/router';
import { unsuppliedItemInputs } from '@archon/workflows/run-result';
import { itemlessStartRefusal } from '@archon/workflows/start-refusal';
import { resolveInvocationInputs } from '@archon/workflows/utils/workflow-requirements';
import {
  messageInput,
  messageText,
  missingInputsText,
  WorkflowInputContractError,
  type StartMessage,
} from '@archon/workflows/workflow-inputs';
import {
  findWorkflowLoadError,
  type ResolvedWorkflow,
  type WorkflowLoadResult,
  type WorkflowWithSource,
} from '@archon/workflows/schemas/workflow';
import type { ResourceStartBindingIntent } from '@archon/workflows/schemas/resource-start';

import type { BindingRefusal } from './binding-acceptance';
import { worktreeSettingFiles } from './run-pack-settings';
import { StartRefusedError } from './start-refused-error';
import type { OnBindingFile } from './trigger-files';
import { missingWorkflowFix, ruleFix } from './trigger-fixes';

/** The discovery entry a start runs, or why it starts nothing. */
export type StartedWorkflow = WorkflowWithSource | { refused: string };

/**
 * Without `discoveryCwd` the name resolves across every scope. With it, the workflow must
 * come from `<discoveryCwd>/.archon/workflows`: another scope's copy of the same name would
 * run while the run records the directory as its source (#5853). Commands, scripts and
 * composed workflows may still resolve from other scopes; the started workflow may not.
 * A refusal appends a load error for the name: some copy exists but does not load. With a
 * workflow source the refusal still names the directory, wherever that copy lives.
 */
export function selectStartedWorkflow(
  launch: Pick<ResourceStartBindingIntent['launch'], 'workflowName' | 'discoveryCwd'>,
  discovered: Pick<WorkflowLoadResult, 'workflows' | 'errors'>
): StartedWorkflow {
  const { workflowName, discoveryCwd } = launch;
  const workflow = resolveWorkflowName(
    workflowName,
    discovered.workflows.map(entry => entry.workflow)
  );
  const found = discovered.workflows.find(entry => entry.workflow === workflow);
  if (found && (discoveryCwd === undefined || found.source === 'project')) return found;
  const loadError = findWorkflowLoadError(discovered.errors, workflowName);
  const failedToLoad = loadError && `workflow '${workflowName}' failed to load: ${loadError.error}`;
  if (discoveryCwd === undefined)
    return { refused: failedToLoad || `workflow '${workflowName}' is not in this project` };
  const root = resolve(discoveryCwd);
  const checkout = checkoutRootAbove(root);
  return {
    refused:
      `workflow '${workflowName}' is not in the workflow source ${root}: Archon looked in ` +
      `${join(root, '.archon', 'workflows')}` +
      (found ? ` and found it only in the ${found.source} scope` : '') +
      (failedToLoad ? `; ${failedToLoad}` : '') +
      (checkout === undefined
        ? ''
        : `; a workflow source is a checkout root, did you mean ${checkout}?`),
  };
}

/** The checkout whose `.archon/workflows` contains `path`, when the path sits inside one. */
export function checkoutRootAbove(path: string): string | undefined {
  for (let dir = path; dirname(dir) !== dir; dir = dirname(dir)) {
    if (basename(dir) === 'workflows' && basename(dirname(dir)) === '.archon') {
      return dirname(dirname(dir));
    }
  }
  return undefined;
}

function quotedList(names: readonly string[]): string {
  return names.map(name => `'${name}'`).join(', ');
}

/**
 * The binding names a workflow it cannot start, such as one its project no longer has. When
 * the file that made the start is known (`FollowedStart.source`), the refusal names it, this
 * reason and its fix; the text holds only names and paths, as `trigger check` prints. A
 * refusal stores `problem` bare (`preparationRefusal`): a restart has no binding to name.
 */
export class BindingStartsNothingError extends Error {
  constructor(readonly problem: string) {
    super(`The binding starts nothing: ${problem}.`);
    this.name = 'BindingStartsNothingError';
  }
}

/** The workflow requires inputs the start does not supply. */
export class BindingMissingInputsError extends Error {
  override name = 'BindingMissingInputsError';
  constructor(
    workflow: Pick<ResolvedWorkflow, 'name' | 'inputs'>,
    readonly missing: readonly string[],
    { restart }: { restart: boolean }
  ) {
    const text = missingInputsText(
      workflow,
      missing,
      names =>
        `Workflow '${workflow.name}' requires input${names.length === 1 ? '' : 's'} ${quotedList(names)}.`
    );
    // The text of a missing message says how a start gives one, which a restart cannot.
    const message = messageInput(workflow.inputs)?.name;
    super(
      restart && message !== undefined && missing.includes(message)
        ? `A restart repeats the old start, which had no message: start the workflow anew with one. ${text}`
        : text
    );
  }
}

/**
 * A start with no item of a workflow that runs on one; its text is the engine's own
 * (`itemlessStartRefusal`), naming `--item <key>`.
 */
export class BindingNeedsItemError extends Error {
  override name = 'BindingNeedsItemError';
}

/**
 * A top-level start with no item, of a workflow that runs on one, is refused in preparation,
 * before admission, so no run is created and none reads as cancelled. A `workflow:` child
 * skips preparation; its claim decides it. Pack settings are read only when an item input is
 * still unsupplied, so a missing `required` setting keeps failing where the run starts.
 */
async function assertItemNotNeeded(
  settings: PackSettingsSource,
  workflow: ResolvedWorkflow,
  supplied: Record<string, JsonValue> | undefined
): Promise<void> {
  const startInputs =
    unsuppliedItemInputs(workflow, supplied).size === 0
      ? supplied
      : (await resolveRunStartValues(settings, workflow, supplied)).inputs;
  const refused = itemlessStartRefusal(workflow, { child: false, hasItem: false }, startInputs);
  if (refused) throw new BindingNeedsItemError(refused.text);
}

/**
 * The settings a start would read, checked before it takes a slot, so a refusal lands on the
 * item's stop: the values an item-less start needs, then the files its settings name. The
 * run's worktree is cut from the base, so a file only the base holds counts too. A start on
 * another run's checkout opens its files there, not in `cwd`: its run's own start checks them.
 */
export async function assertStartSettings(
  source: PreparedWorkflowSource,
  cwd: string,
  workflow: ResolvedWorkflow,
  supplied: Record<string, JsonValue>,
  { itemKey, checkoutFrom }: Pick<ResourceStartBindingIntent, 'itemKey' | 'checkoutFrom'>
): Promise<void> {
  const settings = preparedPackSettings(source, cwd);
  if (itemKey === undefined) await assertItemNotNeeded(settings, workflow, supplied);
  if (checkoutFrom) return;
  const files = source.packSettings
    ? worktreeSettingFiles(cwd, source.packSettings)
    : { root: cwd };
  await assertReadFileSettings(settings, files, workflow, supplied);
}

/**
 * The message this start carries. A restart replays the old run's message beside its recorded
 * inputs, which already hold it, so nobody gave it for this start. A trigger carries none.
 */
function startMessage(
  overrides: ResourceStartBindingIntent['startOverrides']
): StartMessage | undefined {
  return overrides?.message === undefined
    ? undefined
    : { text: overrides.message, implied: overrides.restart !== undefined };
}

/**
 * The inputs this start takes over from the run it supersedes, without those it reads anew: the
 * ones its item fills, and the one its own message fills.
 */
function inheritedInputs(
  overrides: ResourceStartBindingIntent['startOverrides'],
  workflow: Pick<ResolvedWorkflow, 'inputs'>
): Record<string, JsonValue> {
  const itemInputs = unsuppliedItemInputs(workflow, undefined);
  const fromMessage =
    messageText(startMessage(overrides)) === undefined
      ? undefined
      : messageInput(workflow.inputs)?.name;
  return Object.fromEntries(
    Object.entries(overrides?.takenOverInputs ?? {}).filter(
      ([name]) => name !== fromMessage && !itemInputs.has(name)
    )
  );
}

/**
 * The binding's authored and event inputs, over those it takes over, with the start's message
 * in the input that takes it, checked against the workflow's declared inputs and its pack's
 * settings.
 */
export function resolveBindingInputs(
  intent: Pick<ResourceStartBindingIntent, 'eventInputs' | 'startOverrides'> & {
    launch: Pick<ResourceStartBindingIntent['launch'], 'inputs'>;
  },
  workflow: Pick<ResolvedWorkflow, 'name' | 'inputs' | 'pack'>
): Record<string, JsonValue> {
  // The declared-input contract passes inputs through to a workflow without `inputs:`, which
  // operator-written literals rely on. Event inputs carry untrusted source content, so
  // they reach only a workflow that declares them.
  // A pack setting is declared, by the pack, and checked against its type below.
  const settings = workflow.pack?.settings ?? {};
  const eventInputNames = Object.keys(intent.eventInputs ?? {}).filter(
    name => !Object.hasOwn(settings, name)
  );
  if (workflow.inputs === undefined && eventInputNames.length > 0) {
    throw new StartRefusedError(
      `Workflow '${workflow.name}' declares no inputs; a trigger cannot pass event-mapped ` +
        `input${eventInputNames.length === 1 ? '' : 's'} ` +
        quotedList(eventInputNames.sort()) +
        ". Declare them under 'inputs:' in the workflow."
    );
  }
  try {
    // The same contract `--input` meets: the workflow's own inputs, or its pack's settings
    // checked against their declared types.
    return resolveInvocationInputs(
      workflow,
      {
        ...inheritedInputs(intent.startOverrides, workflow),
        ...intent.launch.inputs,
        ...intent.eventInputs,
      },
      startMessage(intent.startOverrides)
    );
  } catch (error) {
    if (error instanceof WorkflowInputContractError && error.missingRequired.length > 0) {
      throw new BindingMissingInputsError(workflow, error.missingRequired, {
        restart: intent.startOverrides?.restart !== undefined,
      });
    }
    throw error;
  }
}

/**
 * What a binding supplies beside `launch.inputs`: the names its `on` mapping or event
 * fills in (none for a timer, whose job runs `trigger fire` on its file alone), or
 * `'at-fire'` for a fire-only binding, whose `trigger fire --inputs` may supply any name.
 */
export type SuppliedAtStart = { mapped: readonly string[] } | 'at-fire';

/**
 * Why a start of this binding would be refused for its workflow or its inputs, by the
 * validation the start itself runs (`resolveBindingInputs`). Mapped values are known only
 * when the event happens, so they are checked by name: a placeholder stands in for each,
 * and a name that is only a pack setting is left out, with any launch literal it replaces:
 * its value, and so its type, is known only at the start.
 * For `'at-fire'` a missing required input is no problem: the fire may pass it.
 */
export function startedWorkflowInputProblems(
  started: { workflow: Pick<ResolvedWorkflow, 'name' | 'inputs' | 'pack'> } | { refused: string },
  launchInputs: Readonly<Record<string, JsonValue>> | undefined,
  supplied: SuppliedAtStart
): string[] {
  if ('refused' in started) return [started.refused];
  const { workflow } = started;
  const settings = workflow.pack?.settings ?? {};
  const mapped = supplied === 'at-fire' ? [] : supplied.mapped;
  const packOnly = (name: string): boolean =>
    Object.hasOwn(settings, name) && !Object.hasOwn(workflow.inputs ?? {}, name);
  const eventInputs = Object.fromEntries(
    mapped.filter(name => !packOnly(name)).map(name => [name, null])
  );
  // An event value replaces a launch literal of the same name at the start, so a mapped
  // pack setting's literal is never what the start checks.
  const launch = Object.fromEntries(
    Object.entries(launchInputs ?? {}).filter(
      ([name]) => !(packOnly(name) && mapped.includes(name))
    )
  );
  try {
    resolveBindingInputs({ launch: { inputs: launch }, eventInputs }, workflow);
    return [];
  } catch (error) {
    if (supplied === 'at-fire' && error instanceof BindingMissingInputsError) return [];
    return [(error as Error).message];
  }
}

/**
 * What a check refuses about the workflow `file` starts, each with its fix: the workflow is not
 * there, or the inputs the file gives it are wrong (`startedWorkflowInputProblems`).
 */
export function startedWorkflowRefusals(
  file: Pick<OnBindingFile, 'file' | 'pack' | 'binding'>,
  started: StartedWorkflow,
  supplied: SuppliedAtStart
): BindingRefusal[] {
  const { launch } = file.binding;
  const fix = 'refused' in started ? missingWorkflowFix(file, launch.workflowName) : ruleFix(file);
  return startedWorkflowInputProblems(started, launch.inputs, supplied).map(problem => ({
    problem,
    fix,
  }));
}
