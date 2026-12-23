import { ErrorCode } from '@slack/web-api';

/**
 * The error Slack returned for a Web API call, such as `channel_not_found`; undefined for any
 * other failure.
 */
export function platformErrorOf(error: unknown): string | undefined {
  return error instanceof Error &&
    'code' in error &&
    error.code === ErrorCode.PlatformError &&
    'data' in error &&
    typeof error.data === 'object' &&
    error.data !== null &&
    'error' in error.data &&
    typeof error.data.error === 'string'
    ? error.data.error
    : undefined;
}

/** Which Slack failure `error` is, in the SDKs' own codes and numbers; empty for any other error. */
function slackFailure(error: unknown): Record<string, string | number> {
  if (!(error instanceof Error && 'code' in error)) return {};
  // Every code of the Slack SDKs starts with this; a Node error's, such as ECONNREFUSED, does not.
  if (typeof error.code !== 'string' || !error.code.startsWith('slack_')) return {};
  const answered = platformErrorOf(error);
  return {
    code: error.code,
    ...(answered === undefined ? {} : { error: answered }),
    ...('statusCode' in error && typeof error.statusCode === 'number'
      ? { statusCode: error.statusCode }
      : {}),
    ...('retryAfter' in error && typeof error.retryAfter === 'number'
      ? { retryAfter: error.retryAfter }
      : {}),
  };
}

// SDK errors can embed API request bodies, credentials and platform identities, so only the
// error's name and what `slackFailure` returns are logged, never the message. A run id is
// Archon's own identifier, logged only where the operator must find the run outside Slack.
export function logFailure(operation: string, error: unknown, runId?: string): void {
  const err = { name: error instanceof Error ? error.name : 'Error', ...slackFailure(error) };
  console.error(JSON.stringify({ err, platform: 'slack', operation, ...(runId ? { runId } : {}) }));
}
