import { tellOperator } from '@archon/paths/operator-warning';
import { z } from 'zod';
import type { AuthoredNode } from '../schemas';
import { effortLevelSchema, betasSchema } from '../schemas/dag-node';
import { INPUT_NAME_PATTERN, INPUT_NAME_RULE, inputEnvKey } from '../schemas/node-bindings';
import type { EffortLevel } from '../schemas/effort';
import { modelRefSchema, type WorkflowModelRef } from '../schemas/model-binding';
import { workflowDisplaySchema, type WorkflowDisplay } from '../schemas/display';
import {
  resourceNameSchema,
  workflowResourceSchema,
  type WorkflowResource,
} from '../schemas/resource-name';
import {
  workflowRequirementSchema,
  workflowRunBudgetSchema,
  workflowDeprecationSchema,
  workflowInputSpecSchema,
  workflowResultContractSchema,
  workflowContainerPolicySchema,
  workflowWorktreePolicySchema,
} from '../schemas/workflow';
import type {
  WorkflowRequirement,
  WorkflowRunBudget,
  WorkflowDeprecation,
  WorkflowInputSpec,
  WorkflowResultContract,
} from '../schemas/workflow';
import type { PackSettingSpec } from '../schemas/pack-settings';
import { messageInput } from '../workflow-inputs';
import { packSettingValue } from '../pack-setting-value';
import type { numbersAsWritten } from './yaml';
import { getLog } from './log';

/**
 * A hard-reject field: its parsed value (undefined when absent), or the error that rejects the
 * whole workflow. Warn-and-drop fields return the value or undefined instead.
 */
export type ParsedField<T> = { readonly value: T | undefined } | { readonly error: string };

/** Why a field was dropped: the schema's own words, or what it held and, where known, what it takes. */
type DropReason =
  | { readonly error: string; readonly name: string }
  | { readonly value: unknown; readonly valid?: readonly string[]; readonly expected?: string };

function dropReasonText(reason: DropReason): string {
  if ('error' in reason) return reason.error;
  const takes = reason.valid === undefined ? reason.expected : `one of ${reason.valid.join(', ')}`;
  return `${JSON.stringify(reason.value)} is not ${takes ?? 'valid'}`;
}

/** Report a field the workflow runs without, because what it holds is not valid. */
function warnDropped(filename: string, field: string, event: string, reason: DropReason): void {
  getLog().warn({ filename, ...reason }, event);
  tellOperator(`${filename}: '${field}': ${dropReasonText(reason)}. The workflow runs without it.`);
}

/**
 * Parse an optional, schema-validated workflow field with warn-and-drop
 * semantics: a present-but-invalid value is logged and dropped (returns
 * undefined) rather than rejecting the whole workflow, so a typo in one field
 * doesn't abort the discovery pass. Mirrors the policy used for `tags` /
 * `interactive`. `valid` lists what the field takes, for the warning.
 *
 * The return type is inferred from the schema (`z.output<S>`), so
 * preprocess-based schemas still resolve to their parsed output type rather
 * than their input type.
 */
export function parseOptionalField<S extends z.ZodType>(
  raw: unknown,
  schema: S,
  filename: string,
  field: string,
  event: string,
  valid?: readonly string[]
): z.output<S> | undefined {
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  if (raw !== undefined) {
    warnDropped(filename, field, event, { value: raw, ...(valid && { valid }) });
  }
  return undefined;
}

/** Parse worktree policy fields through their schemas, warning and dropping invalid values. */
export function parseWorktreePolicy(
  raw: unknown,
  filename: string
): z.infer<typeof workflowWorktreePolicySchema> | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    warnDropped(filename, 'worktree', 'invalid_worktree_block_ignored', { value: raw });
    return undefined;
  }
  const shape = workflowWorktreePolicySchema.shape;
  const catchInvalidField = <S extends z.ZodType>(key: string, field: S): z.ZodType<z.output<S>> =>
    field.catch(ctx => {
      if (ctx.input !== undefined) {
        warnDropped(filename, `worktree.${key}`, `invalid_worktree_${key}_value_ignored`, {
          value: ctx.input,
        });
      }
      return field.parse(undefined);
    });
  const fields = Object.fromEntries(
    Object.entries(shape).map(([key, field]) => [key, catchInvalidField(key, field)])
  ) as { [K in keyof typeof shape]: z.ZodType<z.output<(typeof shape)[K]>> };
  const policy = z.object(fields).parse(raw);
  for (const [key, value] of Object.entries(policy)) {
    if (value === undefined) Reflect.deleteProperty(policy, key);
  }
  return Object.keys(policy).length > 0 ? policy : undefined;
}

/**
 * Parse workflow-level container policy (folder-project container backend).
 * Same warn-and-ignore pattern as `worktree`. `enabled` pins the container
 * backend on without `--container`; `write_back` chooses
 * whether the finished run's overlay diff pauses for review or applies directly.
 */
export function parseContainerPolicy(
  raw: unknown,
  filename: string
): z.infer<typeof workflowContainerPolicySchema> | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    warnDropped(filename, 'container', 'invalid_container_block_ignored', { value: raw });
    return undefined;
  }
  const rawContainer = raw as Record<string, unknown>;
  const enabled = parseOptionalField(
    rawContainer.enabled,
    workflowContainerPolicySchema.shape.enabled,
    filename,
    'container.enabled',
    'invalid_container_enabled_value_ignored'
  );
  const writeBack = parseOptionalField(
    rawContainer.write_back,
    workflowContainerPolicySchema.shape.write_back,
    filename,
    'container.write_back',
    'invalid_container_write_back_value_ignored'
  );
  const policy: z.infer<typeof workflowContainerPolicySchema> = {};
  if (enabled !== undefined) policy.enabled = enabled;
  if (writeBack !== undefined) policy.write_back = writeBack;
  return policy.enabled !== undefined || policy.write_back !== undefined ? policy : undefined;
}

/**
 * Parse workflow-level run budget (#2814). Malformed REJECTS: a misspelt or
 * invalid ceiling must not silently mean no ceiling. The strict schema rejects unknown keys, so `budget` needs no
 * KNOWN_WORKFLOW_NESTED_KEYS entry.
 */
export function parseRunBudget(raw: unknown): ParsedField<WorkflowRunBudget> {
  if (raw === undefined) return { value: undefined };
  const parsedBudget = workflowRunBudgetSchema.safeParse(raw);
  if (!parsedBudget.success) {
    return {
      error: `Invalid budget: expected { max_work_units?: positive integer, max_spend_usd?: positive number } declaring at least one ceiling (${parsedBudget.error.issues[0]?.message ?? 'invalid value'}).`,
    };
  }
  return { value: parsedBudget.data };
}

/**
 * Parse workflow-level deprecation marker (#2781). A malformed block REJECTS the workflow instead of warn-and-ignore: silently
 * dropping it would ship a bundled default with no removal warning at all,
 * defeating the whole deprecation window.
 */
export function parseDeprecation(raw: unknown): ParsedField<WorkflowDeprecation> {
  if (raw === undefined) return { value: undefined };
  const parsedDeprecation = workflowDeprecationSchema.safeParse(raw);
  if (!parsedDeprecation.success) {
    return {
      error:
        'Invalid deprecated: expected { message: string } — the sentence carried in the run-start deprecation notice (#2781).',
    };
  }
  return { value: parsedDeprecation.data };
}

/**
 * Parse mutates_checkout — boolean, omitted means true (apply the checkout rule).
 * Invalid non-boolean values are dropped with a warning.
 * When false, the executor skips the checkout rule and allows concurrent runs on the same checkout.
 */
export function parseMutatesCheckout(raw: unknown, filename: string): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'boolean') return raw;
  warnDropped(filename, 'mutates_checkout', 'invalid_mutates_checkout_value_ignored', {
    value: raw,
  });
  return undefined;
}

/** `observes: true` or `observes: false`; anything else is refused, since it decides what an ending records. */
export function parseObserves(raw: unknown): ParsedField<boolean> {
  if (raw === undefined || typeof raw === 'boolean') return { value: raw };
  return { error: "Invalid 'observes': expected true or false" };
}

/**
 * Parse optional tags — type-narrow, trim, and dedupe so authors can't
 * ship ["GitLab", "GitLab ", "gitlab"] as three distinct values.
 * An explicit empty array is preserved (suppresses keyword inference in the
 * UI); an absent or invalid block leaves `tags` undefined (falls back to
 * inference). Same warn-and-ignore pattern as the worktree block.
 */
export function parseTags(raw: unknown, filename: string): string[] | undefined {
  if (Array.isArray(raw)) {
    return [
      ...new Set(
        raw
          .filter((t): t is string => typeof t === 'string')
          .map(t => t.trim())
          .filter(t => t.length > 0)
      ),
    ];
  }
  if (raw !== undefined) {
    warnDropped(filename, 'tags', 'invalid_tags_block_ignored', { value: raw });
  }
  return undefined;
}

/**
 * Parse optional requires — the external-capability enum list (today only
 * `github`) that refuses a start or a resume when the run's user hasn't connected
 * that identity (see unmetRequirement). Same warn-and-drop policy as
 * `tags`: invalid entries are dropped with a warning; an absent/empty list leaves
 * `requires` undefined. Without this parser the field is silently discarded at load and
 * the capability gate can never fire for a discovered workflow.
 */
export function parseRequires(raw: unknown, filename: string): WorkflowRequirement[] | undefined {
  if (!Array.isArray(raw)) {
    if (raw !== undefined) {
      warnDropped(filename, 'requires', 'invalid_workflow_requires_block_ignored', { value: raw });
    }
    return undefined;
  }
  const valid: WorkflowRequirement[] = [];
  for (const entry of raw) {
    const parsed = workflowRequirementSchema.safeParse(entry);
    if (parsed.success) valid.push(parsed.data);
    else
      warnDropped(filename, 'requires', 'invalid_workflow_requires_entry_ignored', {
        value: entry,
      });
  }
  const deduped = [...new Set(valid)];
  return deduped.length > 0 ? deduped : undefined;
}

/** What reading the default of an input that is also a setting of the workflow's pack needs. */
interface PackSettingInputs {
  /** Undefined without a pack, or when the pack declares none. */
  readonly settings: Readonly<Record<string, PackSettingSpec>> | undefined;
  /** Of the workflow file. */
  readonly asWritten: ReturnType<typeof numbersAsWritten>;
  /** See `ParseContext.admittedRun`. */
  readonly admittedRun: boolean | undefined;
}

/**
 * Parse optional inputs — the declared signature (#2470). A declaration that cannot be honoured
 * is a load error: dropping it would let the workflow start without a value its author requires.
 * Only a run already admitted drops a block that is not a mapping, and the inputs `readInput`
 * marks, with a warning. The default of an input that is also a setting of the workflow's pack
 * is checked by {@link checkedSettingDefaults}. An absent or empty block leaves `inputs`
 * undefined — a workflow with no declared inputs keeps Phase-1 behaviour untouched.
 */
export function parseInputs(
  raw: unknown,
  filename: string,
  packSettings: PackSettingInputs
): ParsedField<Record<string, WorkflowInputSpec>> {
  if (raw === undefined || raw === null) return { value: undefined };
  if (
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    (Object.getPrototypeOf(raw) !== Object.prototype && Object.getPrototypeOf(raw) !== null)
  ) {
    if (packSettings.admittedRun !== true)
      return {
        error:
          "'inputs:' must be a mapping of input names to their declarations, such as 'inputs: { areas: { required: true } }'",
      };
    warnDropped(filename, 'inputs', 'invalid_workflow_inputs_block_ignored', { value: raw });
    return { value: undefined };
  }
  const authored = checkedSettingDefaults(raw as Record<string, unknown>, packSettings);
  if ('error' in authored) return authored;
  const valid = validInputSpecs(authored.inputs, filename, packSettings.admittedRun);
  if (typeof valid === 'string') return { error: valid };
  const collision = inputEnvKeyCollision(Object.keys(valid));
  if (collision !== null) return { error: collision };
  return { value: Object.keys(valid).length > 0 ? valid : undefined };
}

/**
 * The authored inputs, with the default of each pack setting as its checked text. A number is
 * first read as it was written, as in the pack's declaration and the project's file. A run
 * already admitted keeps a default that is refused now: a refusal would strand it.
 */
function checkedSettingDefaults(
  rawInputs: Record<string, unknown>,
  { settings = {}, asWritten, admittedRun }: PackSettingInputs
): { inputs: Record<string, unknown> } | { error: string } {
  const inputs = { ...rawInputs };
  for (const [name, setting] of Object.entries(settings)) {
    const spec = Object.hasOwn(inputs, name) ? inputs[name] : undefined;
    if (spec === null || typeof spec !== 'object' || !('default' in spec)) continue;
    const written = asWritten(spec.default, 'inputs', name, 'default');
    const checked = packSettingValue(setting, written);
    if ('error' in checked && admittedRun !== true)
      return {
        error:
          `Input '${name}' is a setting of this workflow's pack, and its ` +
          (typeof written === 'number'
            ? 'number default cannot be read as written: the file uses a YAML alias or merge for it, or has a YAML error such as a duplicated key. Write the default in quotes'
            : `default ${checked.error}`),
      };
    inputs[name] = { ...spec, default: 'error' in checked ? written : checked.value };
  }
  return { inputs };
}

function validInputSpecs(
  rawInputs: Record<string, unknown>,
  filename: string,
  admittedRun: boolean | undefined
): Record<string, WorkflowInputSpec> | string {
  const valid: Record<string, WorkflowInputSpec> = {};
  for (const [name, authored] of Object.entries(rawInputs)) {
    const read = readInput(name, authored);
    if ('error' in read) {
      if (admittedRun !== true || !read.admittedRunDrops) return read.error;
      // The run was admitted without this input: a refusal now would strand it.
      warnDropped(filename, `inputs.${name}`, 'invalid_workflow_input_ignored', {
        name,
        error: read.error,
      });
      continue;
    }
    const other = read.spec.from === undefined ? undefined : messageInput(valid);
    if (other !== undefined)
      return `Inputs '${other.name}' and '${name}' both declare 'from: message': the message fills one input`;
    valid[name] = read.spec;
  }
  return valid;
}

/**
 * One input's declaration, or what is wrong with it. `admittedRunDrops` marks the mistakes that
 * older versions dropped with a warning, so a run may have been admitted with one; the others
 * have always refused the workflow.
 */
function readInput(
  name: string,
  authored: unknown
): { spec: WorkflowInputSpec } | { error: string; admittedRunDrops: boolean } {
  if (!INPUT_NAME_PATTERN.test(name))
    return {
      error: `Input '${name}' has an invalid name: ${INPUT_NAME_RULE}`,
      admittedRunDrops: true,
    };
  const sessionConflict = sessionInputContradiction(name, authored);
  if (sessionConflict !== null) return { error: sessionConflict, admittedRunDrops: false };
  // A name with nothing after it is an input without keys, as in pack.yaml. Read here and not
  // in the schema: the API's types are generated from it and would gain a null.
  const parsed = workflowInputSpecSchema.safeParse(authored ?? {});
  if (!parsed.success)
    return {
      error: `Input '${name}' is invalid (${z.prettifyError(parsed.error)})`,
      admittedRunDrops: true,
    };
  const itemConflict = itemInputContradiction(name, parsed.data);
  if (itemConflict !== null) return { error: itemConflict, admittedRunDrops: false };
  if (parsed.data.required === true && parsed.data.default !== undefined)
    return {
      error: `Input '${name}' declares both 'required' and 'default': with a default the input is optional, so keep one`,
      admittedRunDrops: true,
    };
  return { spec: parsed.data };
}

function sessionInputContradiction(name: string, spec: unknown): string | null {
  if (spec === null || typeof spec !== 'object' || !('session' in spec) || spec.session !== true)
    return null;
  const conflict =
    ['default', 'from', 'result_of', 'at', 'history_of', 'reset_on'].find(key =>
      Object.hasOwn(spec, key)
    ) ?? ('required' in spec && spec.required === false ? 'required' : undefined);
  return conflict === undefined ? null : `Session input '${name}' cannot declare '${conflict}'`;
}

/**
 * An input filled from the item (`result_of`, `history_of`) takes no `required`, `default` or
 * `from`, reads one of them, and the keys that qualify one (`at`, `reset_on`) need it.
 */
function itemInputContradiction(name: string, spec: WorkflowInputSpec): string | null {
  return qualifierContradiction(name, spec) ?? filledInputContradiction(name, spec);
}

/** `result_of` and `history_of` exclude each other, and `at`/`reset_on` each need theirs. */
function qualifierContradiction(name: string, spec: WorkflowInputSpec): string | null {
  if (spec.result_of !== undefined && spec.history_of !== undefined)
    return `Input '${name}' declares both 'result_of' and 'history_of': an input reads either the latest result or the runs`;
  if (spec.at !== undefined && spec.result_of === undefined)
    return `Input '${name}' declares 'at' without 'result_of': 'at' only says which result a result_of input reads`;
  if (spec.reset_on === undefined) return null;
  if (spec.history_of === undefined)
    return `Input '${name}' declares 'reset_on' without 'history_of': 'reset_on' only says where a history_of input's runs start`;
  return spec.reset_on === spec.history_of
    ? `Input '${name}' declares 'reset_on' equal to 'history_of': every run of '${spec.history_of}' would end its own window, so the input would always be empty`
    : null;
}

/** An input filled from the item takes no `required`, `default` or `from`. */
function filledInputContradiction(name: string, spec: WorkflowInputSpec): string | null {
  const key =
    spec.result_of !== undefined
      ? 'result_of'
      : spec.history_of !== undefined
        ? 'history_of'
        : null;
  if (key === null) return null;
  const other =
    spec.required === true
      ? 'required'
      : spec.default !== undefined
        ? 'default'
        : spec.from !== undefined
          ? 'from'
          : null;
  return other === null
    ? null
    : `Input '${name}' declares both '${key}' and '${other}': a ${key} input is filled from the run's item, so it takes no '${other}'`;
}

/**
 * Reject env-key mangling collisions: two names that fold to the same
 * INPUTS_<UPPER_SNAKE> env key would silently clobber each other for
 * bash/script sub-run nodes (Task 17). Catch it where all names are visible: a
 * workflow's own inputs, and those inputs together with its pack's settings. A
 * colliding pair is a hard load error, not a warn-and-drop. The same name listed
 * twice is one input, not a collision.
 */
export function inputEnvKeyCollision(names: Iterable<string>): string | null {
  const envKeyOwners = new Map<string, string>();
  for (const name of new Set(names)) {
    const envKey = inputEnvKey(name);
    const existing = envKeyOwners.get(envKey);
    if (existing !== undefined) {
      return `Inputs '${existing}' and '${name}' both map to env var '${envKey}' — rename one so each input has a unique env key`;
    }
    envKeyOwners.set(envKey, name);
  }
  return null;
}

/**
 * `final` meant three things: a side run, a finished item and a rerun with nothing to do.
 * Each is its own declaration now, so there is no alias to translate it to.
 */
const RETURNS_FINAL_REMOVED =
  "Invalid 'returns': returns.final was removed. List the outcomes that finish the item in returns.ends, and declare observes: true on a workflow whose runs are not steps of their item (an advice stage, a shadow judgment, a drain, a post-merge check)";

/** The parsed `returns:` declaration: the selected node id and what the engine reads from it. */
export interface ParsedReturns {
  readonly node: string;
  readonly result: WorkflowResultContract | undefined;
}

const returnsObjectSchema = workflowResultContractSchema.extend({
  node: z.string().trim().min(1),
});

/**
 * Parse optional returns: the node id whose output IS this workflow's result (#2470),
 * as `returns: <id>` or `returns: { node: <id>, ... }` (`workflowResultContractSchema`). Every part the
 * engine reads from that output is a key of the object form, never a sibling field and
 * never inferred from a name. An unknown key is refused rather than dropped: dropping
 * one would silently ignore a declared contract. A present but invalid value is refused
 * too; dropping it would fall back to positional sink selection.
 *
 * `returns` must name a top-level node id. Checked here (not in validateDagStructure,
 * which takes nodes and is reused for loop_group bodies / the expander with no
 * `returns` in scope) against the parsed top-level nodes. The outcome's schema is
 * checked on the assembled workflow, and again after include expansion when the node
 * is an include alias.
 */
export function parseReturns(
  raw: unknown,
  dagNodes: readonly AuthoredNode[],
  filename: string
): ParsedField<ParsedReturns> {
  if (raw === undefined) return { value: undefined };
  if (typeof raw === 'object' && raw !== null && 'final' in raw)
    return { error: RETURNS_FINAL_REMOVED };
  const parsed =
    typeof raw === 'string'
      ? returnsObjectSchema.safeParse({ node: raw })
      : returnsObjectSchema.safeParse(raw);
  if (!parsed.success) {
    getLog().debug({ filename, value: raw }, 'invalid_workflow_returns_value_rejected');
    return {
      error: `Invalid 'returns': expected the non-empty id of a top-level node whose output is this workflow's result, or { node: <id>, outcome?: <field>, asks?: <field>, options?: [{ id, does, cost }], names?: [<name>] | true, other?: <boolean>, waits?: <field>, ends?: [<outcome>], stops?: [<outcome>], summary?: <field> } (${z.prettifyError(parsed.error)})`,
    };
  }
  const { node, ...result } = parsed.data;
  if (!dagNodes.some(n => n.id === node)) {
    return {
      error: `Workflow declares returns: '${node}' but no top-level node has that id`,
    };
  }
  return { value: { node, result: Object.keys(result).length === 0 ? undefined : result } };
}

/**
 * Parse optional `display:`, the workflow's words for a person, field by field. Words never
 * stop a run, so nothing here refuses the workflow: an unknown key is ignored, a malformed
 * field is dropped, and a malformed or missing `label` drops the block, each with a warning
 * naming it, as `pack-document.ts` drops a bad group. Each field stays strict inside, so a
 * misspelt nested key is named rather than silently showing no words. What the kept fields
 * name is checked against the workflow by `withoutDisplayProblems` (`display-contract.ts`).
 */
export function parseDisplay(
  raw: unknown,
  workflowName: string,
  warnings: string[]
): WorkflowDisplay | undefined {
  if (raw === undefined) return undefined;
  const warn = (message: string): void => {
    warnings.push(`Workflow '${workflowName}': ${message}`);
  };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    warn("'display' is not an object of words, so it is ignored");
    return undefined;
  }
  const shape = workflowDisplaySchema.shape;
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!Object.hasOwn(shape, key)) {
      warn(
        key === 'answers'
          ? "display.answers is no longer read and is ignored: an ask option's words are its 'label' in returns.options"
          : `unknown display key '${key}' is ignored`
      );
      continue;
    }
    const parsed = shape[key as keyof typeof shape].safeParse(value);
    if (parsed.success) {
      kept[key] = parsed.data;
      continue;
    }
    const why = z.prettifyError(parsed.error);
    if (key === 'label') {
      warn(`display.label is invalid, so the whole display block is ignored (${why})`);
      return undefined;
    }
    warn(`display.${key} is invalid and ignored (${why})`);
  }
  const display = workflowDisplaySchema.safeParse(kept);
  if (!display.success) {
    warn(
      `display has no label, so the whole display block is ignored (${z.prettifyError(display.error)})`
    );
    return undefined;
  }
  return display.data;
}

/** `resource: build` or `resource: { name: build, capacity: 3 }`, as one shape. */
export function parseWorkflowResource(raw: unknown): ParsedField<WorkflowResource> {
  if (raw === undefined) return { value: undefined };
  const parsed =
    typeof raw === 'string'
      ? resourceNameSchema.transform(name => ({ name })).safeParse(raw)
      : workflowResourceSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const at = issue?.path.length ? ` (${issue.path.join('.')})` : '';
    return {
      error: `Invalid 'resource'${at}: ${issue?.message ?? 'expected a resource name or { name, capacity }'}`,
    };
  }
  return { value: parsed.data };
}

/**
 * The workflow-level `effort:`, warn-and-drop like `webSearchMode`. The DAG executor's
 * `workflowLevelOptions` reads `workflow.effort` as the default a node without its own
 * `effort` inherits.
 */
export function parseWorkflowEffort(raw: unknown, filename: string): EffortLevel | undefined {
  return parseOptionalField(
    raw,
    effortLevelSchema,
    filename,
    'effort',
    'invalid_workflow_effort_value_ignored',
    effortLevelSchema.options
  );
}

/**
 * Workflow-level `model:`: one ref or a model preference list. A malformed value rejects the
 * workflow; dropping it would run every node on the config default without saying so.
 */
export function parseWorkflowModel(raw: unknown): ParsedField<WorkflowModelRef> {
  // A bare `model:` key parses as null and has always meant "no model".
  if (raw === undefined || raw === null) return { value: undefined };
  const parsed = modelRefSchema.safeParse(raw);
  if (parsed.success) return { value: parsed.data };
  // An array matches the list branch, whose issue names the broken entry. Anything else
  // fails both branches as a bare "Invalid input", so name the shapes that are accepted.
  const issue = parsed.error.issues[0];
  const reason =
    issue !== undefined && issue.code !== 'invalid_union'
      ? issue.message
      : 'expected a model ref string or a preference list of @aliases ending in a tier or model id';
  return { error: `Invalid workflow-level model: ${reason}.` };
}

/**
 * fallbackModel: non-empty trimmed string. Inline trim rather than
 * `safeParse` so a stray surrounding space is normalised rather than rejected.
 */
export function parseFallbackModel(raw: unknown, filename: string): string | undefined {
  const fallbackModelTrimmed = typeof raw === 'string' ? raw.trim() : '';
  const fallbackModel = fallbackModelTrimmed.length > 0 ? fallbackModelTrimmed : undefined;
  if (raw !== undefined && fallbackModel === undefined) {
    warnDropped(filename, 'fallbackModel', 'invalid_workflow_fallback_model_value_ignored', {
      value: raw,
      expected: 'a non-empty string',
    });
  }
  return fallbackModel;
}

/**
 * betas: trim, drop empties, then validate the cleaned list through
 * `betasSchema` (non-empty array of non-empty strings). An empty result
 * drops the field entirely — the Claude SDK expects a populated beta header
 * or none at all. The schema's `.nonempty()` enforces non-emptiness at
 * runtime, so the cleaned list reaches the SDK validated without a cast.
 */
export function parseBetas(raw: unknown, filename: string): string[] | undefined {
  if (raw === undefined) return undefined;
  const cleaned = Array.isArray(raw)
    ? raw
        .filter((b): b is string => typeof b === 'string')
        .map(b => b.trim())
        .filter(b => b.length > 0)
    : [];
  const betasResult = betasSchema.safeParse(cleaned);
  if (betasResult.success) return betasResult.data;
  warnDropped(filename, 'betas', 'invalid_workflow_betas_value_ignored', { value: raw });
  return undefined;
}
