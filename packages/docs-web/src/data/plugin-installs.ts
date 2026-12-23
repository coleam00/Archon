/** How many Archon installs added each plugin, from the anonymous `plugin_installed` event. */
import { z } from 'astro/zod';

/** Archon's PostHog project. An id, not a secret: reading it takes the key. */
const QUERY_URL = 'https://us.posthog.com/api/projects/385007/query/';

/**
 * One install counts once per spelling of a plugin's id, however often it repeats the add,
 * and updates do not count. CI sends no telemetry (`OPT_OUTS` in `@archon/paths`). Anyone can
 * send an event with the public capture key, so one without an id must not fail the parse
 * below and hide every count. The window is fixed because PostHog deletes events after a year
 * on our plan, so an "all time" number would shrink. PostHog returns 100 rows unless a query
 * has a LIMIT.
 */
const QUERY = `
  SELECT properties.plugin_id, count(DISTINCT distinct_id) AS installs
  FROM events
  WHERE event = 'plugin_installed'
    AND properties.action = 'add'
    AND properties.plugin_id IS NOT NULL
    AND timestamp > now() - INTERVAL 365 DAY
  GROUP BY properties.plugin_id
  ORDER BY installs DESC
  LIMIT 50000`;

const responseSchema = z.object({
  results: z.array(z.tuple([z.string(), z.number().int().nonnegative()])),
});

/**
 * Installs by plugin id as reported, or undefined when they are unknown. Counts are an extra
 * on the page, so a missing key (every local and pull request build) or a PostHog failure
 * leaves them out and says so; it does not stop the site from deploying.
 */
export async function fetchInstallCounts({
  fetch: request = globalThis.fetch,
  key = process.env.POSTHOG_PERSONAL_API_KEY,
  log = console.warn,
}: {
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  key?: string;
  log?: (message: string) => void;
} = {}): Promise<[id: string, installs: number][] | undefined> {
  if (!key) {
    log('[plugins] No install counts: POSTHOG_PERSONAL_API_KEY is not set');
    return undefined;
  }
  try {
    const response = await request(QUERY_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: { kind: 'HogQLQuery', query: QUERY } }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return responseSchema.parse(await response.json()).results;
  } catch (error) {
    log(
      `[plugins] No install counts: PostHog query failed: ${error instanceof Error ? error.message : String(error)}`
    );
    return undefined;
  }
}
