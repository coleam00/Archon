/**
 * What a webhook delivery does to the source it names: `receive` admits it and rings, `ring` only
 * rings. Both let the source's plugin check the sender and say what the delivery means.
 */
import { randomUUID } from 'node:crypto';
import { createLogger } from '@archon/paths';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import {
  type KeptSourceMessage,
  type WebhookSourceRequest,
  type WebhookSourceResult,
  webhookSourceResultSchema,
} from '@archon/workflows/webhook-source-plugin';
import type { EventSet, LoadedSource } from './event-set';
import { redeliverMappingRefusals } from './retry-start';
import type { SourceAdmission } from './source-admission';
import type { WebhookSourceHostDependencies } from './source-plugins';

const log = createLogger('webhook-sources');

export type WebhookSourceOutcome = 'accepted' | 'malformed' | 'unauthenticated' | 'conflict';

/**
 * What became of a delivery that may only ring. `refused` covers everything a stranger can meet,
 * so the caller cannot tell which sources exist.
 */
export type WebhookRingOutcome = 'rung' | 'malformed' | 'refused';

export interface SourceDeliveries {
  receive(sourceInstanceId: string, request: WebhookSourceRequest): Promise<WebhookSourceOutcome>;
  /**
   * Ring for what a verified delivery says may have changed, and do nothing else: it records no
   * receipt, which would make the same body a replay at `receive`, and starts nothing. A verified
   * delivery that names no change is `rung` as well. Throws when a bell cannot be stored.
   */
  ring(sourceInstanceId: string, request: WebhookSourceRequest): Promise<WebhookRingOutcome>;
}

/** What is kept of `request`: its body and the headers its source named, so never a signature. */
function keptOf(
  { body, headers }: WebhookSourceRequest,
  named: readonly string[]
): KeptSourceMessage {
  return {
    body,
    headers: Object.fromEntries(
      named.flatMap(name => (headers[name] === undefined ? [] : [[name, headers[name]]]))
    ),
  };
}

/** Takes deliveries for the sources of `events`; `admit` records one and its starts. */
export function sourceDeliveries(
  events: EventSet,
  admit: (
    sourceInstanceId: string,
    acceptance: SourceReceiptAcceptance,
    keep?: KeptSourceMessage
  ) => Promise<SourceAdmission>,
  dependencies: Pick<WebhookSourceHostDependencies, 'getReceipt' | 'bells'>
): SourceDeliveries {
  // A delivery is handled by the set it arrived on, whatever a refresh does meanwhile.
  const sourceOf = (sourceInstanceId: string): LoadedSource | undefined =>
    events.current.sources.find(source => source.sourceInstanceId === sourceInstanceId);

  /** What the source's plugin makes of a delivery once it has checked who sent it. */
  const verified = async (
    { plugin, sourceInstanceId }: LoadedSource,
    request: WebhookSourceRequest
  ): Promise<WebhookSourceResult> => {
    let result;
    try {
      result = webhookSourceResultSchema.parse(await plugin.receive(request));
    } catch (error) {
      log.error(
        { err: error as Error, sourceInstanceId, stage: 'normalize' },
        'webhook_source_failed'
      );
      throw new Error(`Webhook source '${sourceInstanceId}' failed to normalize a receipt`, {
        cause: error,
      });
    }
    if (result.status === 'rejected')
      log.warn(
        {
          sourceInstanceId,
          stage: 'authenticate',
          reason: result.reason,
          attemptId: randomUUID(),
        },
        'webhook_source_rejected'
      );
    return result;
  };

  return {
    async receive(sourceInstanceId, request): Promise<WebhookSourceOutcome> {
      const source = sourceOf(sourceInstanceId);
      if (!source) throw new Error(`Unknown webhook source instance '${sourceInstanceId}'`);
      const { plugin } = source;
      const result = await verified(source, request);
      if (result.status === 'rejected') return result.reason;
      // Verified, so its source can map it again: the store keeps it when a binding refuses it.
      const keep = plugin.kept && keptOf(request, plugin.kept.headers);
      const admitted = await admit(sourceInstanceId, result.acceptance, keep);
      if (admitted.outcome === 'conflict') return 'conflict';
      // A replay rings too: its first ring may have failed, and a read decides anyway.
      if (result.changes?.length) await dependencies.bells.ring(sourceInstanceId, result.changes);
      if (admitted.replay) {
        const retried = await redeliverMappingRefusals(
          dependencies.getReceipt,
          acceptance => admit(sourceInstanceId, acceptance, keep),
          admitted.receiptId,
          result.acceptance
        );
        const unread = retried.flatMap(retry => (retry.kind === 'unread' ? [retry.error] : []));
        if (unread.length > 0) throw new Error(unread.join('; '));
      }
      return result.acceptance.outcome === 'malformed' ? 'malformed' : 'accepted';
    },
    async ring(sourceInstanceId, request): Promise<WebhookRingOutcome> {
      const source = sourceOf(sourceInstanceId);
      if (!source?.bells) return 'refused';
      // `verified` has logged why its plugin failed.
      const result = await verified(source, request).catch(() => undefined);
      if (result?.status !== 'received') return 'refused';
      if (result.changes?.length) await dependencies.bells.ring(sourceInstanceId, result.changes);
      return result.acceptance.outcome === 'malformed' ? 'malformed' : 'rung';
    },
  };
}
