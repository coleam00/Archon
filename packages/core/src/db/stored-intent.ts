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

type UnknownKeyIssue = { path: readonly PropertyKey[]; keys: readonly string[] };

export function parseStoredResourceStartIntent(value: unknown): ResourceStartBindingIntent {
  let candidate = value;
  const dropped = new Set<string>();
  for (let pass = 0; pass < 20; pass += 1) {
    const parsed = resourceStartBindingIntentSchema.safeParse(candidate);
    if (parsed.success) {
      logDropped([...dropped]);
      return parsed.data;
    }
    if (!parsed.error.issues.every(issue => issue.code === 'unrecognized_keys')) throw parsed.error;
    const issues: UnknownKeyIssue[] = parsed.error.issues.flatMap(issue =>
      issue.code === 'unrecognized_keys' ? [{ path: issue.path, keys: issue.keys }] : []
    );
    for (const issue of issues)
      for (const key of issue.keys)
        dropped.add([...issue.path.map(String), key].filter(Boolean).join('.'));
    candidate = dropUnknownKeys(candidate, issues);
  }
  throw new Error('a stored start intent still had unknown keys after stripping them');
}

/** The same value without the unknown keys each issue names at its own path. */
function dropUnknownKeys(value: unknown, issues: readonly UnknownKeyIssue[]): unknown {
  const copy = structuredClone(value);
  for (const issue of issues) {
    let node: unknown = copy;
    for (const segment of issue.path) {
      if (Array.isArray(node)) node = node[Number(segment)];
      else if (node !== null && typeof node === 'object')
        node = (node as Record<string, unknown>)[String(segment)];
      else {
        node = undefined;
        break;
      }
    }
    if (node === null || typeof node !== 'object' || Array.isArray(node)) continue;
    for (const key of issue.keys) delete (node as Record<string, unknown>)[key];
  }
  return copy;
}

function logDropped(dropped: readonly string[]): void {
  if (dropped.length === 0) return;
  const keys = [...new Set(dropped)].sort();
  const signature = keys.join('\u0000');
  if (!loggedKeySets.has(signature)) {
    loggedKeySets.add(signature);
    getLog().warn({ keys }, 'db.resource_start_intent_unknown_keys_stripped');
  }
}
