import { fixtureFetchResponse } from './github-fixture.mjs';
// Two spellings of one id add up, and an id the catalog does not list is ignored.
process.env.POSTHOG_SERVICE_API_KEY = 'fixture-key';
const installs = [['Test-Author/test-pack', 1203], ['test-author/test-pack', 1], ['test-author/archived-forge', 1], ['test-author/unlisted', 9]];
const nativeFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (/^https:\/\/(?:(?:api\.)?github|raw\.githubusercontent)\.com\//.test(url)) return fixtureFetchResponse(url);
  if (url.startsWith('https://us.posthog.com/')) return Response.json({ results: installs });
  return nativeFetch(input, init);
};
