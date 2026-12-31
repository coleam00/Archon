/**
 * How this server sends a webhook: over https only, to public addresses only, following no
 * redirect. The MCP SDK's sender holds those rules: it resolves the host at every send, refuses
 * when any address is private, and connects only to the addresses it checked. The MCP Events
 * engine sends through this; the plain signed webhook of issue 7937 is to send through it too.
 */
import type { WebhookSender } from '@modelcontextprotocol/server/ext/events';
import { nodeWebhookSender } from '@modelcontextprotocol/server/ext/events/node';

const send = nodeWebhookSender();

/** Never `trusted`: that would exempt a URL from the https and address rules. */
export const sendOutgoingWebhook: WebhookSender = request => send({ ...request, trusted: false });
