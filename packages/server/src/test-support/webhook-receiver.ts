/**
 * An MCP client's side of webhook delivery: a callback that answers the verification challenge
 * and keeps what it is sent, and the requests that subscribe it. The signature is checked here
 * as Standard Webhooks says, from the secret the client gave, not with the SDK's own code.
 */
import { createHmac, randomBytes } from 'node:crypto';
import type { WebhookSender } from '@modelcontextprotocol/server/ext/events';
import { mcpAnswer, mcpRequest, type McpAnswer, type McpEndpoint } from './operation-surface';

export const CALLBACK = 'https://client.example/events';

export const newWebhookSecret = (): string => `whsec_${randomBytes(32).toString('base64')}`;

export interface WebhookPost {
  url: string;
  headers: Readonly<Record<string, string>>;
  body: {
    type?: string;
    eventId?: string;
    cursor: string;
    data: { change: string; ref: string; item?: string };
  };
  text: string;
}

/** Whether one of the signatures `post` carries was made with `secret`. */
export function signedWith({ headers, text }: WebhookPost, secret: string): boolean {
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64');
  const signature = createHmac('sha256', key)
    .update(`${headers['webhook-id']}.${headers['webhook-timestamp']}.${text}`)
    .digest('base64');
  return (headers['webhook-signature'] ?? '').split(' ').includes(`v1,${signature}`);
}

export interface WebhookReceiver {
  /** Answers one POST; also what the server under test sends through. */
  sender: WebhookSender;
  /** Every POST that is an event, in the order it came. */
  events: WebhookPost[];
  /** Every other POST: verifications, gaps and terminations. */
  controls: WebhookPost[];
  /** How it answers: the challenge, or a status for an event. A test may replace both. */
  echo: (challenge: string) => string;
  status: number;
  /** The first `count` events, once they are there. */
  received(count: number, withinMs?: number): Promise<WebhookPost[]>;
}

export function webhookReceiver(): WebhookReceiver {
  const receiver: WebhookReceiver = {
    events: [],
    controls: [],
    echo: challenge => challenge,
    status: 200,
    sender: async ({ url, headers, body: text }) => {
      const body = JSON.parse(text) as WebhookPost['body'] & { challenge?: string };
      (body.eventId === undefined ? receiver.controls : receiver.events).push({
        url,
        headers,
        body,
        text,
      });
      if (body.type !== 'verification') return { status: receiver.status, body: '' };
      const challenge = receiver.echo(body.challenge ?? '');
      return { status: 200, body: JSON.stringify({ challenge }) };
    },
    received: async (count, withinMs = 6000) => {
      const until = Date.now() + withinMs;
      while (receiver.events.length < count && Date.now() < until) await Bun.sleep(20);
      if (receiver.events.length < count)
        throw new Error(`${String(receiver.events.length)} of ${String(count)} events came.`);
      return receiver.events.slice(0, count);
    },
  };
  return receiver;
}

export interface SubscribeRequest {
  secret: string;
  url?: string;
  cursor?: string;
  ttlMs?: number;
  arguments?: Record<string, unknown>;
}

/** `events/subscribe` for `attention.changed`, a refresh when the subscription exists. */
export function subscribeRequest(
  app: McpEndpoint,
  token: string,
  { secret, url = CALLBACK, ...params }: SubscribeRequest
): Promise<Response> {
  return mcpRequest(
    app,
    'events/subscribe',
    { name: 'attention.changed', delivery: { mode: 'webhook', url, secret }, ...params },
    { authorization: `Bearer ${token}` }
  );
}

export interface Subscribed {
  id: string;
  refreshBefore: string;
  cursor: string | null;
  truncated: boolean;
}

/** Subscribe, which must be granted. */
export async function subscribe(
  app: McpEndpoint,
  token: string,
  request: SubscribeRequest
): Promise<Subscribed> {
  const answer: McpAnswer = await mcpAnswer(await subscribeRequest(app, token, request));
  if (answer.error !== undefined) throw new Error(JSON.stringify(answer.error));
  return answer.result as unknown as Subscribed;
}
