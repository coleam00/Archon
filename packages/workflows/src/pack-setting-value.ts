/**
 * The rule every value of a pack setting is held to, whatever gives it: the pack's declaration,
 * a workflow's own default, the project's file, a start, or a `with:`. Each source applies it at
 * the first moment it knows the value, and passes on the text it returns.
 */
import type { JsonValue } from './output-ref';
import { isBindingDirectiveShape } from './schemas/node-bindings';
import type { PackSettingSpec, WorkflowPack } from './schemas/pack-settings';
import type { WorkflowInputSpec } from './schemas/workflow';

/**
 * A setting's value as its text, or the reason it is not one. YAML booleans are accepted
 * for a `bool` only; any other non-string is refused rather than stringified. A number has
 * already lost what was written (`1.10` reads as 1.1): a settings file and a pack's `default:`
 * hand over its text instead (`numbersAsWritten`), and any other source, such as the JSON of a
 * trigger file, has none left to read.
 */
export function packSettingValue(
  spec: PackSettingSpec,
  raw: unknown
): { value: string } | { error: string } {
  if (typeof raw === 'boolean' && spec.type === 'bool') return { value: String(raw) };
  if (typeof raw !== 'string') {
    return {
      error: `must be a string (quote it in YAML), got ${Bun.inspect(raw, { depth: 0, colors: false })}`,
    };
  }
  switch (spec.type) {
    case 'string':
      return { value: raw };
    case 'bool':
      return raw === 'true' || raw === 'false'
        ? { value: raw }
        : { error: `must be true or false, got '${raw}'` };
    case 'enum':
      return spec.values.includes(raw)
        ? { value: raw }
        : { error: `must be one of ${spec.values.join(', ')}, got '${raw}'` };
    case 'list':
      return raw === '' || raw.split(',').every(item => item.trim() !== '')
        ? { value: raw }
        : { error: `must be a comma-separated list with no empty items, got '${raw}'` };
  }
}

/** A value given to a setting that is not known yet, with what it must be once it is. */
export interface OpenSetting {
  value: JsonValue;
  readonly spec: PackSettingSpec;
}

interface SettingInputs {
  /** The given map, each checked setting as its text. */
  readonly values: Record<string, JsonValue>;
  readonly problems: readonly { readonly name: string; readonly error: string }[];
  /** The settings `isKnown` turned away, unchecked. */
  readonly open: Record<string, OpenSetting>;
}

/**
 * Hold the values given to a workflow or block to the settings of its pack. A name that is also
 * an input it declares is still a setting; a session input names a step, and is none.
 *
 * @param isKnown whether a value is what the callee will get, rather than a reference to it.
 */
export function checkSettingInputs(
  given: Readonly<Record<string, JsonValue>>,
  callee: {
    readonly inputs?: Readonly<Record<string, WorkflowInputSpec>>;
    readonly pack?: Pick<WorkflowPack, 'settings'>;
  },
  isKnown: (value: JsonValue, name: string) => boolean = () => true
): SettingInputs {
  const { settings = {} } = callee.pack ?? {};
  const inputs = callee.inputs ?? {};
  const values = { ...given };
  const problems: { name: string; error: string }[] = [];
  const open: Record<string, OpenSetting> = {};
  for (const [name, value] of Object.entries(given)) {
    if (!Object.hasOwn(settings, name)) continue;
    if (Object.hasOwn(inputs, name) && inputs[name].session === true) continue;
    const spec = settings[name];
    if (!isKnown(value, name)) {
      open[name] = { value, spec };
      continue;
    }
    const checked = packSettingValue(spec, value);
    if ('error' in checked) problems.push({ name, error: checked.error });
    else values[name] = checked.value;
  }
  return { values, problems, open };
}

/** What {@link checkSettingInputs} refuses, for a message that already names the callee. */
export function settingProblemsText(problems: SettingInputs['problems']): string {
  return problems.map(({ name, error }) => `input '${name}' ${error}`).join('; ');
}

/**
 * Whether a `with:` value is complete as it stands. Any `$` may be a reference: a literal one is
 * then only checked later, when the value is resolved.
 */
export function isWrittenValue(value: JsonValue): boolean {
  return typeof value === 'string' ? !value.includes('$') : !isBindingDirectiveShape(value);
}
