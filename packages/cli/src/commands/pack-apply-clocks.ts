/**
 * The clock bindings of `archon pack bindings`. Their files hold the pack's `clock`, and beside it
 * in `settings` what this install chose: the time zone, and the time or days once `archon trigger
 * set` changed them. The pack can change its part, and an apply keeps the install's.
 */
import { problemsText } from '@archon/core/workflows/config-problems';
import { nextClockTime } from '@archon/core/workflows/clock-times';
import { isRecord } from '@archon/paths/record';
import { shellWord } from '@archon/paths/shell-word';
import { clockSettingsSchema } from '@archon/workflows/schemas/clock-trigger';
import { type PackClockBinding, packClockOf } from '@archon/workflows/schemas/pack-bindings';
import { triggerConfigSchema } from '@archon/workflows/schemas/resource-start';
import { type ApplyPlan, type PackFile, writes } from './pack-apply-plan';
import type { Generated } from './pack-next-steps';

/** What a clock binding's file holds of its start: the zone is this machine's unless one is given. */
export function clockFields(binding: PackClockBinding, timeZone: string | undefined) {
  const { timeZone: here } = Intl.DateTimeFormat().resolvedOptions();
  return { clock: packClockOf(binding), settings: { timeZone: timeZone ?? here } };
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

export const clockLine = ({ bindingId, name, next, timeZone }: RegisteredClock): string =>
  `  ${name} starts next at ${next} (${timeZone}). To change its time: archon trigger set ${shellWord(bindingId)} --at <HH:MM>`;
