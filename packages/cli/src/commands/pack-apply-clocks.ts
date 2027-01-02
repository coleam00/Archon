/**
 * The clock bindings of `archon pack bindings`. Their files hold the pack's `clock`, and beside it
 * in `settings` what this install chose: the time zone, and the time or days once `archon trigger
 * set` changed them. The pack can change its part, and an apply keeps the install's.
 */
import { basename } from 'node:path';
import { problemsText } from '@archon/core/workflows/config-problems';
import { nextClockTime } from '@archon/core/workflows/clock-times';
import { isRecord } from '@archon/paths/record';
import { replaceFileAsync } from '@archon/paths/replace-file';
import { shellWord } from '@archon/paths/shell-word';
import { type ClockSettings, clockSettingsSchema } from '@archon/workflows/schemas/clock-trigger';
import { type PackClockBinding, packClockOf } from '@archon/workflows/schemas/pack-bindings';
import { triggerConfigSchema } from '@archon/workflows/schemas/resource-start';
import type { TriggerProvenance } from '@archon/workflows/schemas/trigger-provenance';
import {
  type ApplyPlan,
  ownName,
  type PackFile,
  provenanceOf,
  readPackFile,
  writes,
} from './pack-apply-plan';
import { fileText } from './pack-generated';
import type { Generated } from './pack-next-steps';

/**
 * The file of a clock binding, written to `copy` in `--out`: `config` with what starts it. The zone
 * is this machine's unless one is given.
 */
export function clockFile(
  config: { pack: TriggerProvenance },
  binding: PackClockBinding,
  { copy, timeZone }: { copy: string; timeZone: string | undefined }
) {
  const { timeZone: here } = Intl.DateTimeFormat().resolvedOptions();
  const settings = { timeZone: timeZone ?? here };
  return { ...config, clock: packClockOf(binding), settings, pack: { ...config.pack, copy } };
}

/**
 * Writes what `trigger set` chose to the `--out` copy of the rule in `registered` as well. Once the
 * rule is turned off, the copy is all that is left of it, and it is what turns the rule on again.
 */
export async function recordSettings(registered: unknown, settings: ClockSettings): Promise<void> {
  const copy = provenanceOf(registered)?.copy;
  const file = copy === undefined ? undefined : await readPackFile(copy);
  // `pack bindings` without `--apply` may have rewritten the copy as another kind of rule.
  if (file === undefined || !isRecord(file.value) || file.value.clock === undefined) return;
  await replaceFileAsync(file.file, fileText({ ...file.value, settings }));
}

/**
 * A clock binding's file with the settings of `held`, the file the install has for it: the
 * registered one, else its `--out` copy. `timeZone` is what `--time-zone` chose now. Settings that
 * do not read are refused: written over, the operator's choice would be lost without a word.
 */
export function withHeldSettings(
  item: Generated,
  held: Pick<PackFile, 'file' | 'value'> | undefined,
  timeZone: string | undefined
): Generated {
  if (item.kind !== 'clock' || !isRecord(held?.value) || held.value.settings === undefined)
    return item;
  const chosen = clockSettingsSchema.safeParse(held.value.settings);
  if (!chosen.success)
    throw new Error(
      `The settings in ${held.file} do not read (${problemsText(chosen.error)}), so the time chosen for binding '${item.id}' is not known. Correct them in a copy of the file, register it with archon trigger add, and run this again. Nothing was written.`
    );
  const settings = {
    ...(isRecord(item.document.settings) ? item.document.settings : {}),
    ...chosen.data,
    ...(timeZone !== undefined && { timeZone }),
  };
  return { ...item, document: { ...item.document, settings } };
}

/** A clock rule as an apply leaves it registered. */
export interface RegisteredClock {
  bindingId: string;
  /** The binding's name in the pack. */
  name: string;
  next: string;
  timeZone: string;
}

/** The clock rule a file holds; undefined for any other, or one that does not read. */
function clockRuleOf(value: unknown) {
  const { clock, binding, pack } = triggerConfigSchema.safeParse(value).data ?? {};
  return clock && binding && { clock, bindingId: binding.bindingId, name: pack?.binding };
}

/** The pack's clock rules that are registered once `plan` is carried out. */
export function registeredClocks(plan: ApplyPlan, now: Date): RegisteredClock[] {
  const documents = [
    ...[...writes(plan), ...plan.unchanged].map(({ document }) => document),
    // Kept as it is. `trigger check` and attention report one that does not read.
    ...plan.edited.map(({ present }) => present.value),
  ];
  return documents.flatMap(document => {
    const rule = clockRuleOf(document);
    if (!rule) return [];
    const { clock, bindingId, name = bindingId } = rule;
    return [{ bindingId, name, ...nextClockTime(clock, now) }];
  });
}

/** Why `--time-zone` cannot be applied: a file someone edited is kept, with the zone it has. */
export function zoneRefusals({ edited }: ApplyPlan, timeZone: string | undefined): string[] {
  if (timeZone === undefined) return [];
  return edited.flatMap(({ present, desired }) => {
    const wanted = clockRuleOf(desired?.document);
    if (!wanted || clockRuleOf(present.value)?.clock.timeZone === timeZone) return [];
    return [
      `${present.file} was edited by hand, so this apply keeps it and does not set its time zone. Set it first: archon trigger set ${shellWord(wanted.bindingId)} --time-zone ${shellWord(timeZone)}`,
    ];
  });
}

/**
 * Why the apply cannot go on while the pack moved a binding between a timer and a clock rule and
 * someone edited its file: an edited file is kept, and the old kind would stay beside the new one.
 * `triggers` and `out` are the plans of the triggers directory and of `--out`.
 */
export function movedEditRefusals(
  generated: readonly Generated[],
  triggers: ApplyPlan,
  out: ApplyPlan
): string[] {
  return generated.flatMap(({ id, kind, path }) => {
    if (kind !== 'timer' && kind !== 'clock') return [];
    const before = kind === 'timer' ? 'clock' : 'schedule';
    const moved = ({ edited }: ApplyPlan) =>
      edited
        .map(({ present }) => present)
        .filter(({ name, value }) => name === basename(path) && isRecord(value) && before in value);
    const [registered] = moved(triggers);
    // A copy from before a rename is used by nothing: the new one is written beside it.
    const edited = registered ?? moved(out).find(({ former }) => former === undefined);
    if (edited === undefined) return [];
    const turnOn = kind === 'timer' ? 'trigger schedule install --config' : 'trigger add';
    const steps = [
      ...(registered ? [`archon trigger remove ${basename(ownName(registered), '.json')}`] : []),
      `this command with --only ${id} --force in place of --apply and --schedule`,
      // Removed, it counts as turned off, so the apply alone would leave it off.
      ...(registered ? [`archon ${turnOn} ${shellWord(path)}`] : []),
      'the apply again',
    ];
    return [
      `${edited.file} was edited by hand, and the pack changed binding '${id}' from ${kind === 'timer' ? 'a time of day to a timer' : 'a timer to a time of day'}. An edit cannot be kept across that change. Note it, then run: ${steps.join('; then ')}.`,
    ];
  });
}

export const clockLine = ({ bindingId, name, next, timeZone }: RegisteredClock): string =>
  `  ${name}: next time ${next} (${timeZone}). To change it: archon trigger set ${shellWord(bindingId)} --at <HH:MM>`;
