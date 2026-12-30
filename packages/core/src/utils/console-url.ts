/** The console URL of a run, for messages a chat thread shows. */
import { publicUrl } from '@archon/paths/public-url';

/**
 * `<ARCHON_PUBLIC_URL>/console/r/<runId>`, or `undefined` when no public URL is set: a guessed
 * localhost link would not open for a remote Slack or GitHub reader.
 */
export function consoleRunUrl(runId: string): string | undefined {
  const url = publicUrl();
  return url === undefined ? undefined : `${url.base}/console/r/${encodeURIComponent(runId)}`;
}
