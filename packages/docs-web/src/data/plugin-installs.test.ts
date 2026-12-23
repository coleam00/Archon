import { expect, test } from 'bun:test';
import { fetchInstallCounts } from './plugin-installs';

async function counts(answer: () => Response, key = 'fixture-key') {
  const messages: string[] = [];
  const requests: RequestInit[] = [];
  const result = await fetchInstallCounts({
    key,
    fetch: async (_url, init) => {
      requests.push(init ?? {});
      return answer();
    },
    log: message => messages.push(message),
  });
  return { result, messages, requests };
}

test('counts come back by plugin id, asked with the key', async () => {
  const { result, messages, requests } = await counts(() =>
    Response.json({ results: [['acme/pack', 12]], is_cached: false })
  );
  expect(result).toEqual([['acme/pack', 12]]);
  expect(messages).toEqual([]);
  expect(new Headers(requests[0]?.headers).get('Authorization')).toBe('Bearer fixture-key');
});

test.each([
  ['a refused key', () => new Response('', { status: 401 }), 'HTTP 401'],
  ['an unexpected answer', () => Response.json({ results: [[null, 3]] }), 'PostHog query failed'],
])('%s leaves the counts out with the reason and without the key', async (_case, answer, reason) => {
  const { result, messages } = await counts(answer);
  expect(result).toBeUndefined();
  expect(messages.join()).toContain(reason);
  expect(messages.join()).not.toContain('fixture-key');
});

test('without a key PostHog is not asked', async () => {
  const { result, messages, requests } = await counts(() => Response.json({}), '');
  expect(result).toBeUndefined();
  expect(requests).toEqual([]);
  expect(messages.join()).toContain('POSTHOG_PERSONAL_API_KEY is not set');
});
