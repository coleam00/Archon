import { WebAPIHTTPError, WebAPIPlatformError, WebAPIRateLimitedError } from '@slack/web-api';

/**
 * The error Slack returned for a Web API call, such as `channel_not_found`; undefined for any
 * other failure.
 */
export function platformErrorOf(error: unknown): string | undefined {
  return error instanceof WebAPIPlatformError ? error.data.error : undefined;
}

/** Which Slack failure `error` is, in the SDKs' own codes and numbers; undefined for any other error. */
function slackFailure(error: unknown): Record<string, string | number> | undefined {
  if (!(error instanceof Error && 'code' in error)) return undefined;
  // Every code of the Slack SDKs starts with this; a Node error's, such as ECONNREFUSED, does not.
  if (typeof error.code !== 'string' || !error.code.startsWith('slack_')) return undefined;
  const answered = platformErrorOf(error);
  return {
    code: error.code,
    ...(answered === undefined ? {} : { error: answered }),
    ...(error instanceof WebAPIHTTPError ? { statusCode: error.statusCode } : {}),
    ...(error instanceof WebAPIRateLimitedError ? { retryAfter: error.retryAfter } : {}),
  };
}

// SDK errors can embed API request bodies, credentials and platform identities, so only what
// `slackFailure` returns, or another error's name, is logged, never the message. A Slack error's
// name is its class name, which a minified release build shortens to nothing readable. A run id
// is Archon's own identifier, logged only where the operator must find the run outside Slack.
export function logFailure(operation: string, error: unknown, runId?: string): void {
  const err = slackFailure(error) ?? { name: error instanceof Error ? error.name : 'Error' };
  console.error(JSON.stringify({ err, platform: 'slack', operation, ...(runId ? { runId } : {}) }));
}
