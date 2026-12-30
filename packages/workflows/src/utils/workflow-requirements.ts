/**
 * Workflow capability requirements gate.
 *
 * A workflow may declare `requires: [github]` in its YAML. When it does, the
 * run must be hard-blocked at invocation — before any worktree, clone, or AI
 * cost — if the originating user hasn't connected the required capability.
 *
 * This module is pure: callers resolve the runtime connection status (a DB
 * check) and pass it in. The orchestrator/CLI/web entrypoints own the I/O; this
 * just encodes the policy so all three behave identically.
 */
import type { WorkflowRequirement, WorkflowInputSpec } from '../schemas/workflow';
import type { WorkflowPack } from '../schemas/pack-settings';
import type { JsonValue } from '../output-ref';
import { packSettingValue } from '../pack-settings';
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

/** Resolved connection status for the originating user. */
export interface RequirementContext {
  /** True when the originating user has a usable GitHub connection. */
  githubConnected: boolean;
}

/** The step that connects a user's GitHub identity, as a clause every message can embed. */
export const CONNECT_GITHUB_STEP =
  'connect GitHub (CLI: `archon auth github`, or the Web UI Settings page)';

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

/**
 * Throw WorkflowRequirementError if any declared requirement is unmet. A
 * workflow with no `requires` (or an empty array) always passes.
 */
export function assertWorkflowRequirementsMet(
  workflow: RequirementBearingWorkflow,
  ctx: RequirementContext
): void {
  const requires = workflow.requires ?? [];
  if (requires.includes('github') && !ctx.githubConnected) {
    throw new WorkflowRequirementError('github');
  }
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
    '`include:`/`workflow:` node. In chat, an assistant with the `invoke_workflow` tool ' +
    'supplies them when it starts the workflow. ' +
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
 * against its declared type. A name that is both is the workflow's input. Callers run this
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
 * setting's type. A name that is both is the workflow's input. The start's `message`,
 * undefined for a start that has none, fills the input that takes it.
 *
 * @returns the supplied map with the message in it, a pack setting's value as its checked text.
 * @throws WorkflowInputContractError on an undeclared name (listing the pack settings
 *   too), a mistyped pack setting, a missing required input, or both the message and its input.
 */
export function resolveInvocationInputs(
  workflow: InputBearingWorkflow,
  supplied: Readonly<Record<string, JsonValue>>,
  message: StartMessage | undefined
): Record<string, JsonValue> {
  const context = `Cannot run workflow '${workflow.name ?? 'unknown'}'`;
  includeOnlyRefusal(workflow.inputs, context);
  const settings = workflow.pack?.settings ?? {};
  const resolved: Record<string, JsonValue> = {};
  const forWorkflow: Record<string, JsonValue> = {};
  const filled = suppliedWithMessage(supplied, workflow.inputs, message, context);
  for (const [name, value] of Object.entries(filled)) {
    const spec =
      Object.hasOwn(settings, name) && !Object.hasOwn(workflow.inputs ?? {}, name)
        ? settings[name]
        : undefined;
    if (spec === undefined) {
      forWorkflow[name] = value;
      resolved[name] = value;
      continue;
    }
    const checked = packSettingValue(spec, value);
    if ('error' in checked) {
      throw new WorkflowInputContractError(`${context}: pack setting '${name}' ${checked.error}.`);
    }
    resolved[name] = checked.value;
  }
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
