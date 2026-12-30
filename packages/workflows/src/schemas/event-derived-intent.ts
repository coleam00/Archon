import type { ResourceStartBindingIntent } from './resource-start';

/**
 * The intent fields that come from the event, not from the binding. A binding an operator
 * writes (a trigger file, a source plugin's binding config) never sets them, the SQL store
 * keeps them out of the `intent` column, and a wake rejected before any wait matched keeps
 * none of them in its template. Every site that strips or splits them derives from this list.
 */
export const EVENT_DERIVED_INTENT_KEYS = [
  'eventInputs',
  'checkoutFrom',
  'checkoutPr',
] as const satisfies readonly (keyof ResourceStartBindingIntent)[];
export type EventDerivedIntentKey = (typeof EVENT_DERIVED_INTENT_KEYS)[number];

/** The zod `.omit` mask a schema without the event-derived fields takes. */
export const eventDerivedIntentMask = Object.fromEntries(
  EVENT_DERIVED_INTENT_KEYS.map(key => [key, true])
) as Record<EventDerivedIntentKey, true>;

/** `intent` split into its event-derived fields and the binding's own. */
export function splitEventDerived<
  T extends Partial<Pick<ResourceStartBindingIntent, EventDerivedIntentKey>>,
>(intent: T): { event: Pick<T, EventDerivedIntentKey>; rest: Omit<T, EventDerivedIntentKey> } {
  const rest: Record<string, unknown> = { ...intent };
  const event: Record<string, unknown> = {};
  for (const key of EVENT_DERIVED_INTENT_KEYS) {
    if (key in rest) event[key] = rest[key];
    delete rest[key];
  }
  // A loop over keys cannot prove `Pick`/`Omit` to TypeScript; event-derived-intent.test.ts does.
  return {
    event: event as Pick<T, EventDerivedIntentKey>,
    rest: rest as Omit<T, EventDerivedIntentKey>,
  };
}
