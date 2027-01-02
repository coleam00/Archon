/**
 * Webhook routes — raw source-to-server ingestion endpoints.
 *
 * Registered outside the OpenAPI surface: webhooks are signed
 * machine-to-machine payloads verified against the raw request body, not part
 * of the published API.
 */

import type { OpenAPIHono } from '@hono/zod-openapi';
import type { GitHubAdapter } from '@archon/adapters';
import { createLogger } from '@archon/paths';
import { readSignedBody } from '@archon/core/utils/signed-body';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { WebhookSourceOutcome } from '@archon/core/workflows/source-deliveries';
import type { WebhookSourcePluginHost } from '@archon/core/workflows/source-plugins';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('server');
  return cachedLog;
}

// GitHub caps deliveries at 25 MB; leave headroom without changing API body limits.
export const MAX_WEBHOOK_BODY_BYTES = 32 * 1024 * 1024;

/** The slice of GitHubAdapter the webhook route depends on. */
export type GithubWebhookTarget = Pick<GitHubAdapter, 'receiveWebhook'>;

export function registerGithubWebhookRoute(app: OpenAPIHono, github: GithubWebhookTarget): void {
  app.post('/webhooks/github', async c => {
    const eventType = c.req.header('x-github-event');
    const deliveryId = c.req.header('x-github-delivery');

    try {
      const signature = c.req.header('x-hub-signature-256');
      if (!signature) {
        return c.json({ error: 'Missing signature header' }, 400);
      }

      const payload = await readSignedBody(c.req.raw, { maxBytes: MAX_WEBHOOK_BODY_BYTES });
      if (payload.kind === 'too_large') return c.json({ error: 'Payload too large' }, 413);
      if (payload.kind === 'read_failed') throw payload.error;
      if (payload.kind === 'invalid_utf8') return c.json({ error: 'Body is not UTF-8' }, 400);

      // Conversation handling runs asynchronously without a durable receipt;
      // HTTP 200 does not guarantee that processing will succeed or survive a restart.
      const result = await github.receiveWebhook(payload.body, signature, deliveryId, eventType);
      if (result === 'invalid_signature') return c.json({ error: 'Invalid signature' }, 401);
      if (result === 'malformed') return c.json({ error: 'Malformed payload' }, 400);

      return c.text('OK', 200);
    } catch (error) {
      getLog().error({ err: error as Error, eventType, deliveryId }, 'webhook_endpoint_error');
      return c.json({ error: 'Internal server error' }, 500);
    }
  });
}

const sourceRejections: Record<
  Exclude<WebhookSourceOutcome, 'accepted'>,
  { status: ContentfulStatusCode; error: string }
> = {
  unauthenticated: { status: 401, error: 'Unauthenticated' },
  malformed: { status: 400, error: 'Malformed payload' },
  conflict: { status: 409, error: 'Delivery ID reused with different content' },
};

export function registerWebhookSourceRoutes(
  app: OpenAPIHono,
  sources: Pick<WebhookSourcePluginHost, 'hasSource' | 'receive'>,
  /** Called after a receipt commits, without awaiting, so execution never delays the ACK. */
  onReceiptAccepted?: () => void
): void {
  app.post('/webhooks/sources/:sourceInstanceId', async c => {
    const sourceInstanceId = c.req.param('sourceInstanceId');
    try {
      if (!sources.hasSource(sourceInstanceId))
        return c.json({ error: 'Unknown webhook source' }, 404);
      const body = await readSignedBody(c.req.raw, { maxBytes: MAX_WEBHOOK_BODY_BYTES });
      if (body.kind === 'too_large') return c.json({ error: 'Payload too large' }, 413);
      if (body.kind === 'read_failed') throw body.error;
      if (body.kind === 'invalid_utf8') return c.json({ error: 'Body is not UTF-8' }, 400);
      const result = await sources.receive(sourceInstanceId, {
        body: body.body,
        headers: Object.fromEntries(c.req.raw.headers.entries()),
        receivedAt: new Date().toISOString(),
      });
      if (result !== 'accepted') {
        const { status, error } = sourceRejections[result];
        return c.json({ error }, status);
      }
      onReceiptAccepted?.();
      return c.text('OK', 200);
    } catch (error) {
      getLog().error(
        { err: error as Error, sourceInstanceId, stage: 'receive' },
        'webhook_source_endpoint_error'
      );
      return c.json({ error: 'Internal server error' }, 500);
    }
  });
}
