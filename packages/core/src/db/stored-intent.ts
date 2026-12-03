/**
 * A start's stored intent is history: a receipt outlives the binary that wrote it. A key
 * this binary does not declare is dropped with one warning, while every declared field is
 * still checked.
 */
import { createLogger } from '@archon/paths';
import {
  resourceStartBindingIntentSchema,
  type ResourceStartBindingIntent,
} from '@archon/workflows/schemas/resource-start';

export function parseStoredJson(value: unknown): unknown {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('db.resource_starts');
  return cachedLog;
}

/** A list reads thousands of receipts; one dropped key set is named once, not per row. */
const loggedKeySets = new Set<string>();

export function parseStoredResourceStartIntent(value: unknown): ResourceStartBindingIntent {
  const strict = resourceStartBindingIntentSchema.safeParse(value);
  if (strict.success) return strict.data;
  if (!strict.error.issues.every(issue => issue.code === 'unrecognized_keys')) throw strict.error;
  const keys = [
    ...new Set(
      strict.error.issues.flatMap(issue => (issue.code === 'unrecognized_keys' ? issue.keys : []))
    ),
  ].sort();
  const signature = keys.join('\u0000');
  if (!loggedKeySets.has(signature)) {
    loggedKeySets.add(signature);
    getLog().warn({ keys }, 'db.resource_start_intent_unknown_keys_stripped');
  }
  return resourceStartBindingIntentSchema.strip().parse(value);
}
