import { generateVAPIDKeys, sendNotification, WebPushError } from 'web-push';
import { chmodSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { createLogger, getArchonHome } from '@archon/paths';
import { getDatabase, getDatabaseType } from '@archon/core/db/connection';
import {
  addWebPushSubscription,
  deleteWebPushSubscription,
  listWebPushSubscriptions,
  webPushTakesAsksSince,
  type StoredWebPushSubscription,
} from '@archon/core/db/web-push-subscriptions';
import { hasAnyAttentionNotice } from '@archon/core/db/workflow-events';
import { askItemRef } from '@archon/workflows/attention-item-refs';
import type { AttentionNotice } from '@archon/core/services/attention-notices';
import type { WebPushSubscription, WebPushPayload } from '@archon/core/schemas/web-push';
import {
  recordActivationBaseline,
  type AskPush,
  type PushDestination,
  type PushDestinationState,
  type PushDeliveryResult,
} from './attention-router';

const vapidSchema = z.object({ publicKey: z.string().min(1), privateKey: z.string().min(1) });
export function loadVapidKeys(home: string = getArchonHome()): z.infer<typeof vapidSchema> {
  mkdirSync(home, { recursive: true });
  const path = join(home, 'web-push-vapid.json');
  try {
    return readKeys();
  } catch (err) {
    if (!(err instanceof Error && 'code' in err && err.code === 'ENOENT')) throw err;
  }
  const temporary = join(home, `.web-push-vapid-${randomUUID()}`);
  writeFileSync(temporary, JSON.stringify(generateVAPIDKeys()), {
    mode: 0o600,
    flag: 'wx',
  });
  try {
    try {
      // Publish a complete pair without replacing another server process’s winner.
      linkSync(temporary, path);
    } catch (err) {
      if (!(err instanceof Error && 'code' in err && err.code === 'EEXIST')) throw err;
    }
  } finally {
    unlinkSync(temporary);
  }
  return readKeys();

  function readKeys(): z.infer<typeof vapidSchema> {
    chmodSync(path, 0o600);
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(path, 'utf8'));
    } catch (err) {
      // JSON parser diagnostics can quote private bytes from a malformed key file.
      if (err instanceof SyntaxError) throw new Error('VAPID key file is not valid JSON');
      throw err;
    }
    const parsed = vapidSchema.safeParse(value);
    if (!parsed.success) throw new Error('VAPID key file does not contain a valid key pair');
    return parsed.data;
  }
}

function webPushPayload(notice: AttentionNotice): WebPushPayload {
  const run = { runId: notice.run.id, workflowName: notice.run.workflow_name };
  if (notice.kind !== 'stalled') return { ...run, kind: notice.kind };
  const { nodeId, tools } = notice.stall;
  return { ...run, kind: 'stalled', nodeId, tools };
}

/**
 * Add `userId`'s browser subscription to `destination`. The install's first subscription records
 * the activation baseline, so what was already waiting is not pushed. A module function rather
 * than a method, so a route reaches it only as a named route writer (`route-writers.ts`).
 */
export async function subscribeWebPush(
  destination: WebPushDestination,
  userId: string,
  subscription: WebPushSubscription
): Promise<void> {
  await getDatabase().withTransaction(async query => {
    // Serialize first subscriptions across server processes before checking activation.
    if (getDatabaseType() === 'postgresql')
      await query('LOCK TABLE remote_agent_web_push_subscriptions IN SHARE ROW EXCLUSIVE MODE');
    const subscriptions = await listWebPushSubscriptions(query);
    if (subscriptions.length === 0 && !(await hasAnyAttentionNotice(destination.id, query)))
      await recordActivationBaseline(destination, destination.inlinePlatforms, query);
    await addWebPushSubscription(userId, subscription, query);
  });
}

export class WebPushDestination implements PushDestination {
  readonly id = 'web-push';
  readonly takesStalls = true;
  readonly asks: AskPush = {
    since: webPushTakesAsksSince,
    deliver: ask =>
      this.send({
        runId: ask.runId,
        workflowName: ask.workflowName,
        kind: 'attention',
        ask: askItemRef(ask.id),
      }),
  };
  private readonly log = createLogger('server.web-push');
  constructor(
    /** The platforms that show attention inline, which the activation baseline reads. */
    readonly inlinePlatforms: ReadonlySet<string> = new Set(),
    private readonly sender: typeof sendNotification = sendNotification
  ) {}

  publicKey(): string {
    return loadVapidKeys().publicKey;
  }

  async state(): Promise<PushDestinationState> {
    return (await listWebPushSubscriptions()).length > 0 ? 'active' : 'no_subscribers';
  }

  deliver(notice: AttentionNotice): Promise<PushDeliveryResult> {
    return this.send(webPushPayload(notice));
  }

  /** Send `message` to every browser; it throws when one of them has to be tried again. */
  private async send(message: WebPushPayload): Promise<PushDeliveryResult> {
    const subscriptions = await listWebPushSubscriptions();
    if (subscriptions.length === 0) throw new Error('Web push has no subscribers');
    const keys = loadVapidKeys();
    const payload = JSON.stringify(message);
    let failed = false;
    let delivered = 0;
    for (const subscription of subscriptions) {
      const result = await this.sendToSubscription(subscription, payload, keys);
      if (result === 'delivered') delivered += 1;
      else if (result === 'failed') failed = true;
    }
    if (delivered === 0 && !failed)
      throw new Error('No browser received the push; expired subscriptions were removed');
    if (failed)
      throw new Error('Some web push deliveries failed; retrying the destination on the next scan');
    return {};
  }

  private async sendToSubscription(
    subscription: StoredWebPushSubscription,
    payload: string,
    keys: z.infer<typeof vapidSchema>
  ): Promise<'delivered' | 'expired' | 'failed'> {
    try {
      await this.sender(
        {
          endpoint: subscription.endpoint,
          keys: { p256dh: subscription.p256dh, auth: subscription.auth },
        },
        payload,
        {
          vapidDetails: { subject: 'https://archon.diy', ...keys },
          timeout: 10_000,
        }
      );
      return 'delivered';
    } catch (error) {
      const status = error instanceof WebPushError ? error.statusCode : undefined;
      // Vendor errors contain subscription URLs, headers and bodies; retain only status.
      const err = new Error(
        status === undefined
          ? 'Web push transport failed'
          : `Web push failed with status ${String(status)}`
      );
      this.log.error({ err }, 'web_push.delivery_failed');
      if (status === 404 || status === 410) {
        await deleteWebPushSubscription(subscription.endpoint);
        return 'expired';
      }
      return 'failed';
    }
  }
}
