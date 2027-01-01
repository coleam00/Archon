/**
 * The declared-input contract (#2470, #2554), shared by every call surface.
 *
 * A workflow's `inputs:` block is one contract with three callers:
 *   - `include:` resolves it at LOAD time (include/inputs-macro.ts), splicing values into
 *     `$INPUTS.<name>` before the DAG is ever persisted;
 *   - `workflow:` resolves a child's `with:` at RUN time (`resolveCallerInputs` in
 *     child-runs.ts), persisting the resolved map to the child's `metadata.inputs`;
 *   - a DIRECT top-level invocation resolves it at the invocation gate (#2554) —
 *     `resolveTopLevelInputs` in utils/workflow-requirements.ts — from values supplied
 *     by the CLI's `--input name=value` or `runStart`'s `inputs` map.
 *
 * Every fresh run's complete `$INPUTS` (pack settings, declared defaults, supplied
 * values) is then merged once at start by `resolveRunStartInputs` in pack-settings.ts.
 *
 * They must agree — a map accepted by one and rejected by another would make the same
 * workflow behave differently depending on how it was called. This module is the single
 * implementation they all go through, so parity is structural rather than a comment
 * asking three files to stay in sync.
 *
 * Semantics (identical on every surface): a workflow that declares NO `inputs:` keeps
 * Phase-1 passthrough (the caller's map is forwarded verbatim). One that declares
 * `inputs:` applies each spec's `default` for an omitted name, rejects an unsupplied
 * `required` input, and rejects a caller key the workflow does not declare. On every surface,
 * a name that is also a setting of the callee's pack takes only a value of the setting's type
 * (pack-setting-value.ts).
 *
 * One input may take its value from the start's message (`from: message`). The message of a
 * top-level start or a `workflow:` child reaches it through {@link suppliedWithMessage}. An
 * included workflow has no message of its own: its includer fills the input through `with:`.
 */
import type { WorkflowDefinition, WorkflowInputSpec } from './schemas/workflow';
import { INPUT_NAME_PATTERN, INPUT_NAME_RULE } from './schemas/node-bindings';
import type { InputDeclaration, JsonValue } from './output-ref';
import { packSettingsKey } from './pack-key';
import { checkSettingInputs, settingProblemsText } from './pack-setting-value';

/** A workflow's declared `inputs:` block, or undefined when it declares none. */
export type DeclaredInputs = WorkflowDefinition['inputs'];

/** The input names a workflow declares: its own `inputs:` and its pack's settings. */
export function declaredInputNames(
  workflow: Pick<WorkflowDefinition, 'inputs' | 'pack'>
): string[] {
  return [...Object.keys(workflow.inputs ?? {}), ...Object.keys(workflow.pack?.settings ?? {})];
}

/** Which `$INPUTS` names a workflow declares, and whether it accepts any other. */
export function inputDeclaration(
  workflow: Pick<WorkflowDefinition, 'inputs' | 'pack'>
): InputDeclaration {
  return {
    names: [...new Set(declaredInputNames(workflow))],
    open: workflow.inputs === undefined,
  };
}

export function sessionInputNames(inputs: DeclaredInputs): ReadonlySet<string> {
  return new Set(
    Object.entries(inputs ?? {})
      .filter(([, spec]) => spec.session === true)
      .map(([name]) => name)
  );
}

/** A workflow with a session input runs only when another workflow includes it. */
export function isIncludeOnly(inputs: DeclaredInputs): boolean {
  return sessionInputNames(inputs).size > 0;
}

export function includeOnlyRefusal(inputs: DeclaredInputs, context: string): void {
  if (!isIncludeOnly(inputs)) return;
  const names = [...sessionInputNames(inputs)];
  throw new WorkflowInputContractError(
    `${context}: the workflow declares session input${names.length === 1 ? '' : 's'} ${quoteNames(names)} and must be included by another workflow.`
  );
}

/** The input the start's message fills, when the workflow declares one. */
export function messageInput(
  inputs: DeclaredInputs
): { name: string; spec: WorkflowInputSpec } | undefined {
  const found = Object.entries(inputs ?? {}).find(([, spec]) => spec.from === 'message');
  return found && { name: found[0], spec: found[1] };
}

/**
 * The message a start carries. `implied`: nobody gave it for this start, because a restart
 * replays it or a fan-out child's item doubles as it. It may then stand beside a value for
 * the message input, which wins.
 */
export interface StartMessage {
  readonly text: string;
  readonly implied: boolean;
}

/** The text a start's message gives; undefined when it has none, or only blank text. */
export function messageText(message: StartMessage | undefined): string | undefined {
  return message === undefined || message.text.trim() === '' ? undefined : message.text;
}

/**
 * The caller's map with the start's message in the input that takes it. Blank text is no
 * value for that input, however it is given, so a `default` still applies and a required
 * one is reported missing.
 *
 * @throws WorkflowInputContractError when the caller gave both a message and the input.
 */
export function suppliedWithMessage(
  supplied: Readonly<Record<string, JsonValue>>,
  declared: DeclaredInputs,
  message: StartMessage | undefined,
  context: string
): Record<string, JsonValue> {
  const name = messageInput(declared)?.name;
  if (name === undefined) return { ...supplied };
  const { [name]: value, ...others } = supplied;
  const given = value !== undefined && !(typeof value === 'string' && value.trim() === '');
  const text = messageText(message);
  if (given) {
    if (text !== undefined && message?.implied === false)
      throw new WorkflowInputContractError(
        `${context}: input '${name}' takes the message, and this start gives both. Give the message or input '${name}', not both.`
      );
    return { ...supplied };
  }
  return text === undefined ? others : { ...others, [name]: text };
}

/**
 * Why a start that lacks required inputs is refused, the same on every surface: `ordinary`
 * words the inputs the message does not fill, as that surface does. The description of what
 * to write comes last, because a stored refusal is cut at its end.
 */
export function missingInputsText(
  workflow: Pick<WorkflowDefinition, 'inputs'> & { name?: string },
  missing: readonly string[],
  ordinary: (names: readonly string[]) => string
): string {
  const input = messageInput(workflow.inputs);
  if (input === undefined || !missing.includes(input.name)) return ordinary(missing);
  const others = missing.filter(name => name !== input.name);
  const description = input.spec.description?.trim();
  return [
    ...(others.length > 0 ? [ordinary(others)] : []),
    `Workflow '${workflow.name ?? 'unknown'}' needs a message.`,
    "Give it as the start's `message` (on the CLI: `--message <text>`; in the console: the " +
      "message box; in chat: the text after the workflow's name; on a `workflow:` node: " +
      `\`input:\`), or as input '${input.name}'.`,
    ...(description ? [`What to write: ${description}`] : []),
  ].join(' ');
}

/**
 * Thrown when a caller's supplied map violates the callee's declared contract.
 *
 * `undeclared`, `missingRequired` and `mistypedSettings` (a value its pack setting's type
 * refuses) carry the offending names as data so a caller can re-shape the remediation for its
 * own surface — a direct run must say
 * `--input name=value`, not "pass it through `with:`" — without parsing the message
 * string. Exactly one is non-empty for a contract violation; all are empty for the
 * malformed name {@link assertInputNames} refuses.
 */
export class WorkflowInputContractError extends Error {
  readonly undeclared: readonly string[];
  readonly missingRequired: readonly string[];
  readonly mistypedSettings: readonly string[];

  constructor(
    message: string,
    details?: {
      undeclared?: readonly string[];
      missingRequired?: readonly string[];
      mistypedSettings?: readonly string[];
    }
  ) {
    super(message);
    this.name = 'WorkflowInputContractError';
    this.undeclared = details?.undeclared ?? [];
    this.missingRequired = details?.missingRequired ?? [];
    this.mistypedSettings = details?.mistypedSettings ?? [];
  }
}

/** Render `'a', 'b'` for an error message, sorted for a deterministic string. */
function quoteNames(names: readonly string[]): string {
  return names
    .slice()
    .sort()
    .map(n => `'${n}'`)
    .join(', ');
}

function requiredThroughWith(calleeLabel: string, names: readonly string[]): string {
  const one = names.length === 1;
  return `${calleeLabel} requires input${one ? '' : 's'} ${quoteNames(names)}. Pass ${one ? 'it' : 'them'} through 'with:'.`;
}

/** Whether every start must supply this input itself: a start that does not is refused. */
export function requiresCallerValue(spec: WorkflowInputSpec): boolean {
  return spec.session === true || spec.required === true;
}

/**
 * Resolve a caller's supplied map against a callee's declared `inputs:`.
 *
 * @param given - the caller's `with:` values, already substituted to concrete
 *   JSON values (#2637 — a boolean/number/array keeps its logical type here).
 * @param declared - the callee's `inputs:` block (undefined ⇒ Phase-1 passthrough).
 * @param context - message prefix identifying the call site, e.g. `Node 'review'`.
 * @param calleeLabel - how the callee is named in errors, e.g. `included block 'blk'`.
 * @throws WorkflowInputContractError on an undeclared key or a missing required input.
 */
export function resolveDeclaredInputs(
  given: Record<string, JsonValue>,
  declared: DeclaredInputs,
  context: string,
  calleeLabel: string
): Record<string, JsonValue> {
  if (declared === undefined) return given;
  // No message here: a run's caller filled it in already, and an include has none.
  const supplied = suppliedWithMessage(given, declared, undefined, context);

  // Reject caller keys the callee does not declare. Checked before defaults so a typo
  // ('stlye' for 'style') fails loudly instead of silently taking the default.
  const undeclared = Object.keys(supplied).filter(k => !Object.hasOwn(declared, k));
  if (undeclared.length > 0) {
    throw new WorkflowInputContractError(
      `${context}: ${calleeLabel} does not declare input${undeclared.length === 1 ? '' : 's'} ${quoteNames(undeclared)}. Declared inputs: ${Object.keys(declared).sort().join(', ') || '(none)'}.`,
      { undeclared }
    );
  }

  const resolved: Record<string, JsonValue> = {};
  const missingRequired: string[] = [];
  for (const [name, spec] of Object.entries(declared)) {
    if (Object.hasOwn(supplied, name)) {
      resolved[name] = supplied[name];
    } else if (spec.default !== undefined) {
      resolved[name] = spec.default;
    } else if (requiresCallerValue(spec)) {
      missingRequired.push(name);
    }
    // Declared, not supplied, not required, no default: omitted. A body that references
    // `$INPUTS.<name>` fails at the reference site rather than here.
  }
  if (missingRequired.length > 0) {
    throw new WorkflowInputContractError(
      `${context}: ${requiredThroughWith(calleeLabel, missingRequired)}`,
      { missingRequired }
    );
  }
  return resolved;
}

/**
 * Resolve a `workflow:` node's `with:` map against the child workflow it launches.
 *
 * The child is a run of its own and reads its own pack's settings, which only that run's
 * invocation (`--input`, a trigger) may set, checked against the setting's type. So the
 * parent's `with:` may not set one; a name the child also declares as its own input stays
 * settable, to a value of the setting's type. The refusal holds whether or not the child
 * declares `inputs:`, so the passthrough of an undeclared child cannot smuggle one in either.
 *
 * `message` is the child's own message: the node's `input:`, or its fan-out item.
 * `isKnown` leaves the type of a value unchecked ({@link checkSettingInputs}): one that only
 * the run knows, or any value of a child that resumes, which settled its own at its start.
 *
 * @returns the child's `inputs`, and the names of those the parent `given`, without the defaults.
 * @throws WorkflowInputContractError on a pack-setting name or a value of the wrong type, then as
 *   {@link suppliedWithMessage} and {@link resolveDeclaredInputs}.
 */
export function resolveCallerInputs(
  supplied: Record<string, JsonValue>,
  callee: Pick<WorkflowDefinition, 'name' | 'inputs' | 'pack'>,
  context: string,
  calleeLabel: string,
  message: StartMessage | undefined,
  isKnown?: (value: JsonValue, name: string) => boolean
): { inputs: Record<string, JsonValue>; given: string[] } {
  includeOnlyRefusal(callee.inputs, `${context}: ${calleeLabel}`);
  const settings = callee.pack?.settings ?? {};
  const setsSetting = Object.keys(supplied).filter(
    name => Object.hasOwn(settings, name) && !Object.hasOwn(callee.inputs ?? {}, name)
  );
  if (callee.pack !== undefined && setsSetting.length > 0) {
    throw new WorkflowInputContractError(
      `${context}: ${calleeLabel} reads ${quoteNames(setsSetting)} as pack '${callee.pack.key}' setting${setsSetting.length === 1 ? '' : 's'}, which 'with:' cannot set. Set ${setsSetting.length === 1 ? 'it' : 'them'} in .archon/packs/${packSettingsKey(callee.pack)}.yaml, or pass --input to the run.`,
      { undeclared: setsSetting }
    );
  }
  const filled = suppliedWithMessage(supplied, callee.inputs, message, context);
  const { values, problems } = checkSettingInputs(filled, callee, isKnown);
  if (problems.length > 0)
    throw new WorkflowInputContractError(
      `${context}: ${calleeLabel} reads settings of its pack: ${settingProblemsText(problems)}.`,
      { mistypedSettings: problems.map(({ name }) => name) }
    );
  try {
    const inputs = resolveDeclaredInputs(values, callee.inputs, context, calleeLabel);
    return { inputs, given: Object.keys(filled) };
  } catch (error) {
    if (!(error instanceof WorkflowInputContractError) || error.missingRequired.length === 0)
      throw error;
    const { missingRequired } = error;
    const text = missingInputsText(callee, missingRequired, names =>
      requiredThroughWith(calleeLabel, names)
    );
    throw new WorkflowInputContractError(`${context}: ${text}`, { missingRequired });
  }
}

/**
 * Declared inputs that a run carries with no caller at all — the defaults of a workflow
 * started directly (CLI / chat / web), which has no parent to stamp `metadata.inputs`.
 *
 * Without this a top-level run of a workflow whose `inputs:` are all defaulted would throw
 * on its own `$INPUTS.<name>` references, while the identical workflow invoked as a
 * `workflow:` child would resolve them. Required inputs are NOT synthesized here: a bare
 * run supplies nothing, so the reference fails at its use site with the normal message.
 */
export function defaultRunInputs(declared: DeclaredInputs): Record<string, JsonValue> | undefined {
  if (declared === undefined) return undefined;
  const defaults: Record<string, JsonValue> = {};
  for (const [name, spec] of Object.entries(declared)) {
    if (spec.default !== undefined) defaults[name] = spec.default;
  }
  return Object.keys(defaults).length > 0 ? defaults : undefined;
}

/**
 * Refuse a supplied name that no workflow can declare ({@link INPUT_NAME_PATTERN}): the check
 * every surface makes before it records a start. Which names one workflow declares is
 * {@link resolveDeclaredInputs}'s to say. The message names the name, never its value.
 *
 * @throws WorkflowInputContractError on the first such name.
 */
export function assertInputNames(names: Iterable<string>): void {
  for (const name of names)
    if (!INPUT_NAME_PATTERN.test(name))
      throw new WorkflowInputContractError(`Invalid input name '${name}': ${INPUT_NAME_RULE}.`);
}
