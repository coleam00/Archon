/**
 * What a workflow needs before it may run: its capability requirements and its declared inputs.
 *
 * A workflow may declare `requires: [github]`. A start and a resume are both refused, before
 * any worktree, claim or AI cost, when the user the run runs as has not connected that
 * capability. `unmetRequirement` is the one rule; it also owns how the connection is read, so
 * no caller can judge another user than the one whose account the run spends.
 */
import type { WorkflowRequirement, WorkflowInputSpec } from '../schemas/workflow';
import type { WorkflowRun } from '../schemas/workflow-run';
import type { WorkflowDeps } from '../deps';
import type { WorkflowPack } from '../schemas/pack-settings';
import type { JsonValue } from '../output-ref';
import { checkSettingInputs } from '../pack-setting-value';
import {
  includeOnlyRefusal,
  missingInputsText,
  resolveDeclaredInputs,
  suppliedWithMessage,
  type StartMessage,
  WorkflowInputContractError,
} from '../workflow-inputs';

/** Minimal shape needed to evaluate requirements — avoids a full WorkflowDefinition dep. */
export interface RequirementBearingWorkflow {
  requires?: readonly WorkflowRequirement[];
}

const connectGithub = (cli: string): string => `connect GitHub (${cli}the Web UI Settings page)`;

/** The step that connects a user's GitHub identity, as a clause every message can embed. */
export const CONNECT_GITHUB_STEP = connectGithub('CLI: `archon auth github`, or ');

/**
 * Thrown when a declared requirement is unmet. `message` is user-facing and
 * actionable (it names the connect step). Callers surface `message` to the
 * platform and abort the invocation without creating a worktree or run row.
 */
export class WorkflowRequirementError extends Error {
  constructor(public readonly requirement: WorkflowRequirement) {
    super(
      `This workflow requires a connected ${requirement} identity, but you haven't connected yours. ` +
        `To run it, ${CONNECT_GITHUB_STEP} and re-invoke. No worktree was created and no AI cost was incurred.`
    );
    this.name = 'WorkflowRequirementError';
  }
}

/** What the requirement check reads of a host. */
type RequirementDeps = Pick<WorkflowDeps, 'isPerUserGitHubEnabled' | 'getUserGithubToken'>;

/**
 * The requirement of `workflow` that `userId`, the user its run runs as, does not meet; undefined
 * when all are met. Checked only where users connect their own account. `getUserGithubToken`
 * answers undefined for a connection it cannot read, which therefore counts as missing.
 *
 * A run with no user meets every requirement: it uses the server's credentials
 * (`resolveGithubTokenOverrides`), and there is nobody whose connecting could clear a refusal.
 */
export async function unmetRequirement(
  deps: RequirementDeps,
  workflow: RequirementBearingWorkflow,
  userId: string | null
): Promise<WorkflowRequirement | undefined> {
  if (!workflow.requires?.includes('github') || !deps.isPerUserGitHubEnabled?.()) return undefined;
  if (userId === null) return undefined;
  return (await deps.getUserGithubToken?.(userId)) ? undefined : 'github';
}

/** Refuse to start `workflow` for `userId`, the user the run would run as, when an `unmetRequirement` stands. */
export async function assertStartRequirements(
  deps: RequirementDeps,
  workflow: RequirementBearingWorkflow,
  userId: string
): Promise<void> {
  const unmet = await unmetRequirement(deps, workflow, userId);
  if (unmet !== undefined) throw new WorkflowRequirementError(unmet);
}

/**
 * Why a run cannot continue for `userId`, the user it runs as (null when its row names none), and
 * the `step` that lets it. `stays` is a sentence to say between the two.
 */
const unmetForResumeText = (userId: string | null, step: string, stays = ''): string =>
  `its workflow requires a GitHub connection, and the user it runs as${userId === null ? '' : ` ('${userId}')`} has no usable one. ` +
  `${stays}That user must ${step}; then the run can be resumed`;

/** What `ResumeRequirementUnmetError` says, without a command: attention shows it as the cause. */
export const connectForResumeText = (userId: string | null): string =>
  unmetForResumeText(userId, connectGithub(''));

/**
 * A resume was refused because the user the run runs as does not meet a requirement of its
 * workflow. Nothing changed the run, so it can be resumed once that user connects.
 */
export class ResumeRequirementUnmetError extends Error {
  constructor(
    run: Pick<WorkflowRun, 'id' | 'status'>,
    readonly requirement: WorkflowRequirement,
    readonly userId: string
  ) {
    super(
      `Run ${run.id} cannot continue: ${unmetForResumeText(userId, CONNECT_GITHUB_STEP, `It stays ${run.status}. `)}.`
    );
    this.name = 'ResumeRequirementUnmetError';
  }
}

/**
 * Refuse to continue `run` when the user its row records, whom it runs as whoever continues it,
 * does not meet a requirement of `workflow`. Call it before anything claims the run.
 */
export async function assertResumeRequirements(
  deps: RequirementDeps,
  workflow: RequirementBearingWorkflow,
  run: Pick<WorkflowRun, 'id' | 'status' | 'user_id'>
): Promise<void> {
  const unmet = await unmetRequirement(deps, workflow, run.user_id);
  if (unmet !== undefined && run.user_id !== null)
    throw new ResumeRequirementUnmetError(run, unmet, run.user_id);
}

// ---------------------------------------------------------------------------
// Declared-input resolution for a TOP-LEVEL invocation (#2470, #2554)
// ---------------------------------------------------------------------------

/** Minimal shape needed to evaluate declared inputs — avoids a full WorkflowDefinition dep. */
export interface InputBearingWorkflow {
  name?: string;
  inputs?: Record<string, WorkflowInputSpec>;
  pack?: WorkflowPack;
}

/**
 * Thrown when a TOP-LEVEL invocation supplies no value for a workflow's `required`
 * input. `message` is user-facing and names the missing inputs plus the channels that
 * can carry them. A workflow runs on its own when its inputs are supplied, and composes
 * unchanged (#2554).
 */
export class WorkflowMissingInputsError extends Error {
  readonly workflowName: string | undefined;

  constructor(
    workflow: InputBearingWorkflow,
    public readonly missing: readonly string[]
  ) {
    super(missingInputsText(workflow, missing, topLevelInputsText));
    this.name = 'WorkflowMissingInputsError';
    this.workflowName = workflow.name;
  }
}

function topLevelInputsText(missing: readonly string[]): string {
  const names = missing.map(n => `'${n}'`).join(', ');
  const plural = missing.length === 1 ? '' : 's';
  return (
    `This workflow requires input${plural} ${names}, and none was supplied. Supply ` +
    `${missing.length === 1 ? 'it' : 'them'} with \`--input ${missing[0]}=<value>\` on the ` +
    'CLI (repeat the flag per input), or fill the run form in the web console. When ' +
    'composing this workflow from another, pass the same values via `with:` on the ' +
    '`include:`/`workflow:` node. In chat, the assistant supplies them when it starts the ' +
    'workflow. ' +
    'No worktree was created and no AI cost was incurred.'
  );
}

/**
 * Resolve a TOP-LEVEL invocation's declared inputs from the values its channel supplied
 * (#2554) — `--input name=value` on the CLI, `runStart`'s `inputs` map, or the
 * console's run form.
 *
 * A supplied name may be one of the workflow's own `inputs:` or one of its pack's
 * settings, which an invocation may set for this one run. A workflow input goes through
 * {@link resolveDeclaredInputs}, the same implementation `include:` and `workflow:` use, so
 * a map accepted when composing is accepted here and vice versa; a pack setting is checked
 * against its declared type, also when the workflow declares it as its input. Callers run this
 * BEFORE any worktree, clone, run row, or AI call, matching where the `workflow:` child
 * path resolves its own `with:` map.
 *
 * Returns ONLY the caller-supplied entries, with `message` in the input that takes it. The
 * run itself layers them over its pack's
 * settings and the declared defaults when it starts, and fixes the result on its row; a
 * `required` pack setting is checked there too, because the project's settings file may
 * supply it.
 *
 * @param message - the message given for this start, blank when there is none.
 * @returns the supplied map, or undefined when nothing was supplied.
 * @throws WorkflowMissingInputsError when a `required` input has no supplied value.
 * @throws WorkflowInputContractError when a supplied key is not declared, a pack
 *   setting's value does not fit its type, or both the message and its input are given.
 */
export function resolveTopLevelInputs(
  workflow: InputBearingWorkflow,
  supplied: Readonly<Record<string, JsonValue>> | undefined,
  message: string
): Record<string, JsonValue> | undefined {
  try {
    const resolved = resolveInvocationInputs(workflow, supplied ?? {}, {
      text: message,
      implied: false,
    });
    return Object.keys(resolved).length > 0 ? resolved : undefined;
  } catch (err) {
    // Re-shape only the missing-required case: its shared message ends in "Pass them
    // through 'with:'", which is the wrong remediation for a direct run.
    if (err instanceof WorkflowInputContractError && err.missingRequired.length > 0) {
      throw new WorkflowMissingInputsError(workflow, err.missingRequired);
    }
    throw err;
  }
}

/**
 * The invocation contract every run-starting channel shares (`--input`, `runStart`,
 * the console, a trigger binding): a supplied name is the workflow's own input, checked by
 * {@link resolveDeclaredInputs}, or one of its pack's settings, checked against the
 * setting's type ({@link checkSettingInputs}). A name that is both goes through both. The
 * start's `message`, undefined for a start that has none, fills the input that takes it.
 *
 * @param knownAtStart names whose value only the start knows, for a check before it: their
 *   type is not checked.
 * @returns the supplied map with the message in it, a pack setting's value as its checked text.
 * @throws WorkflowInputContractError on an undeclared name (listing the pack settings
 *   too), a mistyped pack setting, a missing required input, or both the message and its input.
 */
export function resolveInvocationInputs(
  workflow: InputBearingWorkflow,
  supplied: Readonly<Record<string, JsonValue>>,
  message: StartMessage | undefined,
  knownAtStart: ReadonlySet<string> = new Set()
): Record<string, JsonValue> {
  const context = `Cannot run workflow '${workflow.name ?? 'unknown'}'`;
  includeOnlyRefusal(workflow.inputs, context);
  const settings = workflow.pack?.settings ?? {};
  const filled = suppliedWithMessage(supplied, workflow.inputs, message, context);
  const { values: resolved, problems } = checkSettingInputs(
    filled,
    workflow,
    (_value, name) => !knownAtStart.has(name)
  );
  if (problems.length > 0)
    throw new WorkflowInputContractError(
      `${context}: ${problems.map(({ name, error }) => `pack setting '${name}' ${error}`).join('; ')}.`,
      { mistypedSettings: problems.map(({ name }) => name) }
    );
  const isSettingOnly = (name: string): boolean =>
    Object.hasOwn(settings, name) && !Object.hasOwn(workflow.inputs ?? {}, name);
  const forWorkflow = Object.fromEntries(
    Object.entries(resolved).filter(([name]) => !isSettingOnly(name))
  );
  try {
    resolveDeclaredInputs(forWorkflow, workflow.inputs, context, 'it');
  } catch (err) {
    throw withPackSettingNames(err, Object.keys(settings));
  }
  return resolved;
}

/** An undeclared name is told the pack settings it could also have meant. */
function withPackSettingNames(err: unknown, settingNames: readonly string[]): unknown {
  if (!(err instanceof WorkflowInputContractError)) return err;
  if (err.undeclared.length === 0 || settingNames.length === 0) return err;
  return new WorkflowInputContractError(
    `${err.message} Pack settings: ${[...settingNames].sort().join(', ')}.`,
    { undeclared: err.undeclared }
  );
}
