import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { MemoryRouter } from 'react-router';

// The page as the server's authorization endpoint sends a person to it: the client, the scopes
// it asks for, and the signature over them.
const SIGNED = new URLSearchParams([
  ['client_id', 'hosted-client'],
  ['redirect_uri', 'https://client.example/callback'],
  ['scope', 'operator:read operator:write offline_access'],
  ['exp', '9999999999'],
  ['ba_param', 'client_id'],
  ['ba_param', 'exp'],
  ['ba_param', 'redirect_uri'],
  ['ba_param', 'scope'],
  ['sig', 'signature'],
]).toString();

const dom = new Window({ url: `https://archon.example.com/oauth/consent?${SIGNED}` });
const globals = { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true };
const saved = new Map(
  Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
);
const originalFetch = globalThis.fetch;
/** Each request the page sends, and what the fake server answers it. */
const sent: { url: string; method: string; body: unknown }[] = [];
let clientName: string | undefined;
const assigned: string[] = [];

// Set before the page loads: the auth client takes its origin from the window it finds.
for (const [key, value] of Object.entries(globals)) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
dom.location.assign = (url: string | URL) => {
  assigned.push(String(url));
};
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const body = request.method === 'POST' ? await request.json() : undefined;
    sent.push({ url: request.url, method: request.method, body });
    if (request.url.includes('/oauth2/public-client'))
      return Response.json({ client_id: 'hosted-client', client_name: clientName });
    return Response.json({ redirect: true, url: 'https://client.example/callback?code=c' });
  },
  { preconnect: originalFetch.preconnect }
);

afterAll(() => {
  globalThis.fetch = originalFetch;
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

const { OAuthConsentPage } = await import('./OAuthConsentPage');
let container: ReturnType<typeof dom.document.createElement>;
let unmount: () => Promise<void> = async () => undefined;

afterEach(async () => {
  await unmount();
  // Better Auth's own redirect plugin follows the answer too, which moves the window.
  dom.happyDOM.setURL(`https://archon.example.com/oauth/consent?${SIGNED}`);
  sent.length = 0;
  assigned.length = 0;
});

async function visit(query = SIGNED): Promise<void> {
  const { createRoot } = await import('react-dom/client');
  container = dom.document.createElement('div');
  const root = createRoot(container as unknown as HTMLElement);
  unmount = async () => {
    await act(async () => root.unmount());
  };
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[`/oauth/consent?${query}`]}>
        <OAuthConsentPage />
      </MemoryRouter>
    );
  });
}

function button(label: string) {
  return [...container.querySelectorAll('button')].find(b => b.textContent === label) ?? null;
}

describe('the OAuth consent page', () => {
  test('says in plain words what each scope lets the client do', async () => {
    clientName = 'Hosted Client';
    await visit();
    const text = container.textContent ?? '';
    // Each line says what its scope covers; reading covers every run's files and log on both.
    const lines = [...container.querySelectorAll('li')].map(item => item.textContent ?? '');
    for (const line of lines.slice(0, 2)) expect(line).toContain('full log of every run');
    expect(lines[1]).toContain('answer, approve, start and cancel');
    expect(text).toContain('Stay signed in until you revoke it.');
  });

  test('shows a registered client name as its unverified claim, beside the host it returns to', async () => {
    // Anyone can register a client by DCR and name it after a verified one.
    clientName = 'ChatGPT (chatgpt.com)';
    await visit();
    const text = container.textContent ?? '';
    expect(text).not.toContain('Allow ChatGPT (chatgpt.com)?');
    expect(text).toContain('Allow an unverified client?');
    expect(text).toContain('It calls itself "ChatGPT (chatgpt.com)", which Archon cannot verify.');
    expect(text).toContain('you go back to client.example');
  });

  test('names a client with a metadata-document id by its declared name and its host', async () => {
    const query = new URLSearchParams(SIGNED);
    query.set('client_id', 'https://chatgpt.com/oauth/client.json');
    clientName = 'ChatGPT';
    await visit(query.toString());
    expect(container.textContent).toContain('Allow ChatGPT (chatgpt.com)?');
    await unmount();
    clientName = undefined;
    await visit(query.toString());
    expect(container.textContent).toContain('Allow chatgpt.com?');
  });

  for (const [label, accept] of [
    ['Allow', true],
    ['Deny', false],
  ] as const) {
    test(`${label} posts the answer with the signed query and follows the redirect`, async () => {
      await visit();
      await act(async () => button(label)?.click());
      const consent = sent.find(r => r.url.endsWith('/api/auth/oauth2/consent'));
      expect(consent?.method).toBe('POST');
      expect(consent?.body).toMatchObject({ accept });
      expect(
        new URLSearchParams((consent?.body as { oauth_query: string }).oauth_query).get('sig')
      ).toBe('signature');
      expect(assigned).toEqual(['https://client.example/callback?code=c']);
    });
  }
});
