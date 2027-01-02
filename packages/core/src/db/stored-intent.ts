/**
 * A start's stored intent is history: a receipt outlives the binary that wrote it. A key
 * this binary does not declare is dropped with one warning, while every declared field is
 * still checked.
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { createLogger } from '@archon/paths';
import { z } from 'zod';
import {
  resourceStartBindingIntentSchema,
  type ResourceStartBindingIntent,
} from '@archon/workflows/schemas/resource-start';

export function parseStoredJson(value: unknown): unknown {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

const storedWorkflowNameSchema = z.object({ run: z.object({ workflow_name: z.string() }) });

/** A stored launch's workflow name, or null when the launch does not read. */
export function storedWorkflowName(launch: unknown): string | null {
  try {
    const parsed = storedWorkflowNameSchema.safeParse(parseStoredJson(launch));
    return parsed.success ? parsed.data.run.workflow_name : null;
  } catch {
    // Malformed JSON: the start is reported without its workflow.
    return null;
  }
}

/** A list reads thousands of receipts; one dropped key set is named once, not per row. */
const loggedKeySets = new Set<string>();

type UnknownKeyIssue = { path: readonly PropertyKey[]; keys: readonly string[] };

export function parseStoredResourceStartIntent(value: unknown): ResourceStartBindingIntent {
  const strict = resourceStartBindingIntentSchema.safeParse(value);
  if (strict.success) return strict.data;
  const issues: UnknownKeyIssue[] = strict.error.issues.flatMap(issue =>
    issue.code === 'unrecognized_keys' ? [{ path: issue.path, keys: issue.keys }] : []
  );
  if (issues.length !== strict.error.issues.length) throw strict.error;
  const stripped = resourceStartBindingIntentSchema.safeParse(dropUnknownKeys(value, issues));
  if (!stripped.success) throw stripped.error;
  logDropped(
    issues.flatMap(({ path, keys }) =>
      keys.map(key => [...path.map(String), key].filter(Boolean).join('.'))
    )
  );
  return stripped.data;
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
    createLogger('db.resource_starts').warn(
      { keys },
      'db.resource_start_intent_unknown_keys_stripped'
    );
    tellOperator(
      `A stored start holds fields this version does not know, which are ignored: ${keys.join(', ')}. A newer Archon wrote it.`
    );
  }
}
