/**
 * The forms of a trigger file that the process that watches events starts by itself: `clock` and
 * `attention`, and what neither stands beside.
 */
import { z } from 'zod';
import { attentionTriggerSchema } from './attention-trigger';
import { type ClockTrigger, clockSettingsSchema, clockTriggerSchema } from './clock-trigger';

export const watchedTriggerShape = {
  /** As the file's author wrote it: a pack leaves the zone to `settings` (`withChosenClock`). */
  clock: clockTriggerSchema.partial({ timeZone: true }).optional(),
  settings: clockSettingsSchema.optional(),
  attention: attentionTriggerSchema.optional(),
};

/** What a start by each of these keys is about, which is no run and no item. */
const WATCHED_FORMS = {
  clock: {
    a: 'a clock',
    item: 'A clock binding maps no item: a time is about no item',
    order: 'A clock binding takes no orders: the clock starts it',
  },
  attention: {
    a: 'attention',
    item: 'An attention binding maps no item: its start is about everything new that needs someone',
    order: 'An attention binding takes no orders: attention starts it',
  },
} as const;

type OtherKey = 'schedule' | 'on' | 'item' | 'order';

/** `clock` and `attention` start a binding by themselves, so each stands with nothing else that does. */
export function refineWatched(
  config: Partial<Record<keyof typeof WATCHED_FORMS | OtherKey, unknown>>,
  context: z.RefinementCtx
): void {
  const refuse = (key: 'attention' | OtherKey, message: string): void => {
    if (config[key] !== undefined) context.addIssue({ code: 'custom', message, path: [key] });
  };
  if (config.clock !== undefined)
    refuse('attention', 'A trigger has either a clock or attention, not both');
  for (const form of ['clock', 'attention'] as const) {
    if (config[form] === undefined) continue;
    const { a, item, order } = WATCHED_FORMS[form];
    refuse('schedule', `A trigger has either ${a} or a schedule, not both`);
    refuse('on', `A trigger has either ${a} or on, not both`);
    refuse('item', item);
    refuse('order', order);
  }
}

/**
 * The file with the one clock it runs on: `clock` with the install's `settings` over it. Every
 * reader of a trigger file gets this one, so none of them merges the two.
 */
export function withChosenClock<
  Config extends Pick<z.infer<z.ZodObject<typeof watchedTriggerShape>>, 'clock' | 'settings'>,
>(
  config: Config,
  context: z.RefinementCtx
): Omit<Config, 'clock' | 'settings'> & { clock?: ClockTrigger } {
  const { clock, settings, ...rest } = config;
  if (clock === undefined) {
    if (settings !== undefined)
      context.addIssue({
        code: 'custom',
        message: 'settings holds what this install chose for a clock, and the file has none',
        path: ['settings'],
      });
    return rest;
  }
  const chosen = clockTriggerSchema.safeParse({ ...clock, ...settings });
  if (chosen.success) return { ...rest, clock: chosen.data };
  for (const { message, path } of chosen.error.issues)
    context.addIssue({ code: 'custom', message, path: ['clock', ...path] });
  return z.NEVER;
}
