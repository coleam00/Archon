import { expect, test } from 'bun:test';
import { resolveMcpWebhooks, type McpWebhooksOffReason } from './mcp-webhooks';

const HTTPS = 'https://archon.example.com';

test.each<[string | undefined, string | undefined, McpWebhooksOffReason | 'on']>([
  ['true', HTTPS, 'on'],
  ['true', `${HTTPS}/tools/archon`, 'on'],
  [undefined, HTTPS, 'not_turned_on'],
  ['', HTTPS, 'not_turned_on'],
  ['false', HTTPS, 'not_turned_on'],
  ['ture', HTTPS, 'bad_value'],
  ['1', HTTPS, 'bad_value'],
  ['true', undefined, 'no_public_url'],
  ['true', 'http://localhost:3090', 'public_url_not_https'],
])('ARCHON_MCP_WEBHOOKS=%s with ARCHON_PUBLIC_URL=%s: %s', (webhooks, url, expected) => {
  const resolved = resolveMcpWebhooks({ ARCHON_MCP_WEBHOOKS: webhooks, ARCHON_PUBLIC_URL: url });
  expect(resolved.kind === 'on' ? 'on' : resolved.reason).toBe(expected);
});
