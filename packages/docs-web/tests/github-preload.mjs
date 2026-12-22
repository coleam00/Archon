import { fixtureFetchResponse } from './github-fixture.mjs';
const nativeFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url.startsWith('https://api.github.com/')) return fixtureFetchResponse(url);
  return nativeFetch(input, init);
};
