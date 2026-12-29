/** The one reader of the JSON files archon.diy publishes for the CLI, checked by their schema. */
import { describeIssues } from '@archon/plugin-manifest';
import type { z } from 'zod';

const FETCH_TIMEOUT_MS = 15_000;

/** `what` names the file in an error: "the plugin catalog". */
export async function readSiteJson<T>(what: string, url: string, schema: z.ZodType<T>): Promise<T> {
  let body: unknown;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    body = await response.json();
  } catch (error) {
    throw new Error(`Could not read ${what} ${url}: ${(error as Error).message}`, { cause: error });
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success)
    throw new Error(`This Archon cannot read ${what} ${url}: ${describeIssues(parsed.error)}`);
  return parsed.data;
}
