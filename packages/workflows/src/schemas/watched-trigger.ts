/**
 * The forms of a trigger file that the process that watches events starts by itself: `clock` and
 * `attention`, and what neither stands beside.
 */
import type { z } from 'zod';
import { attentionTriggerSchema } from './attention-trigger';
import { clockTriggerSchema } from './clock-trigger';

export const watchedTriggerShape = {
  clock: clockTriggerSchema.optional(),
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
