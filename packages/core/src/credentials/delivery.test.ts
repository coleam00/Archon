// @archon-test-isolated
import { describe, test, expect } from 'bun:test';
import { CODEX_CREDENTIAL_ENV } from '@archon/providers';
import { registerInProcessProviders } from '@archon/providers/in-process';
import {
  deliverCredential,
  deliverUserCredentials,
  KNOWN_VENDORS,
  normalizeCredentialVendor,
  type ReadCurrentCredential,
  type ResolvedCredential,
} from './delivery';

// Destinations resolve through the registry: which credentials each provider consumes.
registerInProcessProviders();

/** A delivery's owner that no test here asks. */
const unread: ReadCurrentCredential = async () => {
  throw new Error('the owner was not asked');
};

function apiKey(key = 'sk-test-123'): ResolvedCredential {
  return { kind: 'api_key', apiKey: key };
}

function oauth(token = 'oauth-bearer'): ResolvedCredential {
  return { kind: 'oauth', oauthApiKey: token, rawCreds: { access: token } };
}

describe('credentials/delivery', () => {
  describe('KNOWN_VENDORS', () => {
    test('includes the vendor-canonical agent credential ids', () => {
      for (const id of ['anthropic', 'openai', 'github-copilot']) {
        expect(KNOWN_VENDORS.has(id)).toBe(true);
      }
    });

    test('includes the Pi backend vendor ids (full generated coverage)', () => {
      for (const id of ['openrouter', 'google', 'groq', 'xai', 'deepseek', 'together', 'zai']) {
        expect(KNOWN_VENDORS.has(id)).toBe(true);
      }
    });

    test('excludes legacy agent-keyed ids and ambient vendors', () => {
      for (const id of ['claude', 'codex', 'copilot', 'amazon-bedrock']) {
        expect(KNOWN_VENDORS.has(id)).toBe(false);
      }
    });
  });

  describe('normalizeCredentialVendor', () => {
    test('maps legacy agent-keyed ids to vendor ids', () => {
      expect(normalizeCredentialVendor('claude')).toBe('anthropic');
      expect(normalizeCredentialVendor('codex')).toBe('openai');
      expect(normalizeCredentialVendor('copilot')).toBe('github-copilot');
    });

    test('passes vendor ids through unchanged', () => {
      for (const id of ['anthropic', 'openai', 'github-copilot', 'openrouter', 'mystery']) {
        expect(normalizeCredentialVendor(id)).toBe(id);
      }
    });

    test('maps the renamed Pi Azure credential vendor', () => {
      expect(normalizeCredentialVendor('azure-openai-responses')).toBe('azure');
    });
  });

  test.each(['azure', 'azure-openai-responses'])('delivers an Azure key stored as %s', vendor => {
    expect(
      deliverUserCredentials([{ provider: vendor, cred: apiKey('azure-key') }], ['pi'], unread)
    ).toEqual({
      providers: {
        pi: {
          env: {},
          userCredentials: [{ vendor: 'azure', kind: 'api_key', key: 'azure-key' }],
          current: expect.any(Function),
        },
      },
      protectedValues: ['azure-key'],
    });
  });

  describe('anthropic', () => {
    test('api_key → ANTHROPIC_API_KEY only', () => {
      const r = deliverCredential('anthropic', apiKey('sk-ant-xyz'));
      expect(r).toEqual({ env: { ANTHROPIC_API_KEY: 'sk-ant-xyz' } });
    });

    test('oauth (Claude Pro/Max subscription) → CLAUDE_CODE_OAUTH_TOKEN only, nothing Pi reads', () => {
      const r = deliverCredential('anthropic', oauth('claude-oauth-tok'));
      expect(r).toEqual({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'claude-oauth-tok' } });
    });

    test("legacy 'claude' id normalizes to the same delivery", () => {
      const viaLegacy = deliverCredential('claude', apiKey('k'));
      const viaVendor = deliverCredential('anthropic', apiKey('k'));
      expect(viaLegacy).toEqual(viaVendor);
    });
  });

  describe('openai', () => {
    const TOKEN_ENV = CODEX_CREDENTIAL_ENV.chatgptAccessToken;
    const ACCOUNT_ENV = CODEX_CREDENTIAL_ENV.chatgptAccountId;

    function subscription(rawCreds: Record<string, unknown>): ResolvedCredential {
      return { kind: 'oauth', oauthApiKey: 'minted-bearer', rawCreds };
    }

    test('api_key → CODEX_API_KEY for Codex only', () => {
      const r = deliverCredential('openai', apiKey('sk-codex'));
      expect(r).toEqual({ env: { CODEX_API_KEY: 'sk-codex' } });
    });

    test('oauth (ChatGPT subscription) → in-memory Codex login env, no CODEX_HOME and no files', () => {
      const cred = subscription({
        access: 'raw-access',
        refresh: 'ref-tok',
        expires: 123,
        accountId: 'acct-9',
        id_token: 'idt-real',
      });
      // The minted bearer, not the raw access token, is what Codex logs in with.
      expect(deliverCredential('codex', cred)).toEqual({
        env: { [TOKEN_ENV]: 'minted-bearer', [ACCOUNT_ENV]: 'acct-9' },
      });
    });

    test('oauth without an id_token still delivers (legacy Pi-minted blob)', () => {
      const cred = subscription({ access: 'a', refresh: 'r', expires: 1, accountId: 'acct-9' });
      expect(deliverCredential('openai', cred).env).toEqual({
        [TOKEN_ENV]: 'minted-bearer',
        [ACCOUNT_ENV]: 'acct-9',
      });
    });

    test('oauth without an accountId throws a reconnect error', () => {
      expect(() => deliverCredential('openai', subscription({ access: 'a' }))).toThrow(
        /archon ai login openai/
      );
    });
  });

  describe('github-copilot', () => {
    test('api_key and oauth → no env: Pi receives them as request data', () => {
      expect(deliverCredential('github-copilot', apiKey('pat-x')).env).toEqual({});
      expect(deliverCredential('github-copilot', oauth('cop-tok')).env).toEqual({});
    });

    test("legacy 'copilot' id normalizes onto the vendor id", () => {
      const delivery = deliverUserCredentials(
        [{ provider: 'copilot', cred: apiKey('pat-y') }],
        ['pi'],
        unread
      );
      expect(delivery.providers.pi?.userCredentials).toEqual([
        { vendor: 'github-copilot', kind: 'api_key', key: 'pat-y' },
      ]);
    });
  });

  describe('Pi backends', () => {
    test.each(['openrouter', 'google', 'huggingface', 'deepseek', 'google-vertex'])(
      '%s api_key → no env (Pi reads it as request data)',
      vendor => {
        expect(deliverCredential(vendor, apiKey('k')).env).toEqual({});
      }
    );

    test('a subscription Pi does not consume → throws without the value', () => {
      expect(() => deliverCredential('openrouter', oauth('or-secret'))).toThrow(
        /'openrouter' \(Pi backend\) has no subscription delivery/
      );
      expect(() => deliverCredential('openrouter', oauth('or-secret'))).not.toThrow(/or-secret/);
    });
  });

  describe('ambient vendors', () => {
    test('amazon-bedrock → throws (ambient chains are never stored)', () => {
      expect(() => deliverCredential('amazon-bedrock', apiKey())).toThrow(/ambient/);
    });
  });

  describe('unknown vendor', () => {
    test('throws with the list of known vendors', () => {
      expect(() => deliverCredential('mystery', apiKey())).toThrow(
        /Unknown credential vendor 'mystery'/
      );
    });
  });

  describe('deliverUserCredentials', () => {
    const openAiSubscription: ResolvedCredential = {
      kind: 'oauth',
      oauthApiKey: 'oa-access',
      rawCreds: { access: 'oa-access', refresh: 'oa-refresh', id_token: 'oa-id', accountId: 'acc' },
    };
    const openAiGrant = {
      vendor: 'openai',
      kind: 'oauth',
      grant: { access: 'oa-access', refresh: 'oa-refresh', id_token: 'oa-id', accountId: 'acc' },
    } as const;

    test('an OpenAI subscription to Pi is request data only, with no env', () => {
      const delivery = deliverUserCredentials(
        [{ provider: 'openai', cred: openAiSubscription }],
        ['pi'],
        unread
      );
      expect(delivery.providers).toEqual({
        pi: { env: {}, userCredentials: [openAiGrant], current: expect.any(Function) },
      });
      expect(delivery.protectedValues.sort()).toEqual(['oa-access', 'oa-id', 'oa-refresh']);
    });

    test('Codex gets its env and never the grant as data', () => {
      const delivery = deliverUserCredentials(
        [{ provider: 'openai', cred: openAiSubscription }],
        ['codex'],
        unread
      );
      expect(delivery.providers).toEqual({
        codex: {
          env: {
            [CODEX_CREDENTIAL_ENV.chatgptAccessToken]: 'oa-access',
            [CODEX_CREDENTIAL_ENV.chatgptAccountId]: 'acc',
          },
          userCredentials: [],
        },
      });
    });

    test("a run with Pi and Codex nodes gives each its own channel, and Pi none of Codex's env", () => {
      const delivery = deliverUserCredentials(
        [{ provider: 'openai', cred: openAiSubscription }],
        ['pi', 'codex'],
        unread
      );
      expect(Object.keys(delivery.providers.codex?.env ?? {}).sort()).toEqual(
        [CODEX_CREDENTIAL_ENV.chatgptAccessToken, CODEX_CREDENTIAL_ENV.chatgptAccountId].sort()
      );
      expect(delivery.providers.codex?.userCredentials).toEqual([]);
      expect(delivery.providers.pi).toEqual({
        env: {},
        userCredentials: [openAiGrant],
        current: expect.any(Function),
      });
    });

    test("Pi's `current` reads the vendor's grant from its owner and every destination's later requests carry it", async () => {
      const rawCreds = { ...openAiGrant.grant, access: 'oa-access-2', refresh: 'oa-refresh-2' };
      const refreshed: ResolvedCredential = { kind: 'oauth', oauthApiKey: 'oa-access-2', rawCreds };
      const asked: string[] = [];
      const delivery = deliverUserCredentials(
        [{ provider: 'openai', cred: openAiSubscription }],
        ['pi', 'codex'],
        async vendor => {
          asked.push(vendor);
          return refreshed;
        }
      );
      const pi = delivery.providers.pi;
      if (!pi || !('current' in pi)) throw new Error('Pi has no owner to ask');
      const answer = await pi.current('openai');
      const grant = { ...openAiGrant, grant: rawCreds };
      expect(asked).toEqual(['openai']);
      expect(answer).toEqual(grant);
      expect(pi.userCredentials).toEqual([grant]);
      expect(delivery.providers.codex?.env[CODEX_CREDENTIAL_ENV.chatgptAccessToken]).toBe(
        'oa-access-2'
      );
    });

    test("Pi's `current` answers only with what Pi was delivered: another destination's credential and a reconnected kind Pi does not take are refused", async () => {
      // A mixed run: an OpenAI key goes to Pi, a Claude subscription to Claude only.
      const read: string[] = [];
      const delivery = deliverUserCredentials(
        [
          { provider: 'openai', cred: apiKey('oa-key') },
          { provider: 'anthropic', cred: oauth('cl-tok') },
        ],
        ['pi', 'claude'],
        async vendor => {
          read.push(vendor);
          return apiKey('unread');
        }
      );
      const pi = delivery.providers.pi;
      if (!pi || !('current' in pi)) throw new Error('Pi has no owner to ask');
      expect(pi.userCredentials).toEqual([{ vendor: 'openai', kind: 'api_key', key: 'oa-key' }]);
      await expect(pi.current('anthropic')).rejects.toThrow(
        "A provider asked for a 'anthropic' credential it was not delivered."
      );
      expect(read).toEqual([]);

      // An Anthropic key Pi was given is reconnected as a Claude subscription, which Pi
      // does not take: Pi is refused, and Claude's requests carry the subscription.
      const reconnect = deliverUserCredentials(
        [{ provider: 'anthropic', cred: apiKey('sk-ant') }],
        ['pi', 'claude'],
        async () => oauth('cl-tok-2')
      );
      const piAnthropic = reconnect.providers.pi;
      if (!piAnthropic || !('current' in piAnthropic)) throw new Error('Pi has no owner to ask');
      await expect(piAnthropic.current('anthropic')).rejects.toThrow(
        "The connected 'anthropic' credential changed to a kind this provider does not take."
      );
      expect(piAnthropic.userCredentials).toEqual([]);
      expect(reconnect.providers.claude?.env).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'cl-tok-2' });
    });

    test('a Copilot subscription is the refreshable OAuth grant, never a token in env', () => {
      const cred: ResolvedCredential = {
        kind: 'oauth',
        oauthApiKey: 'cop-session',
        rawCreds: { access: 'cop-session', refresh: 'gh-oauth' },
      };
      const delivery = deliverUserCredentials(
        [{ provider: 'github-copilot', cred }],
        ['pi'],
        unread
      );
      expect(delivery.providers.pi?.env).toEqual({});
      expect(delivery.providers.pi?.userCredentials).toEqual([
        {
          vendor: 'github-copilot',
          kind: 'oauth',
          grant: { access: 'cop-session', refresh: 'gh-oauth' },
        },
      ]);
    });

    test('an Anthropic key reaches Claude as env and Pi as data', () => {
      const delivery = deliverUserCredentials(
        [{ provider: 'anthropic', cred: apiKey('sk-ant') }],
        ['claude', 'pi'],
        unread
      );
      expect(delivery.providers).toEqual({
        claude: { env: { ANTHROPIC_API_KEY: 'sk-ant' }, userCredentials: [] },
        pi: {
          env: {},
          userCredentials: [{ vendor: 'anthropic', kind: 'api_key', key: 'sk-ant' }],
          current: expect.any(Function),
        },
      });
    });

    test('a Claude subscription reaches Claude only: Pi does not consume it', () => {
      const delivery = deliverUserCredentials(
        [{ provider: 'anthropic', cred: oauth('cl-tok') }],
        ['claude', 'pi'],
        unread
      );
      expect(delivery).toEqual({
        providers: { claude: { env: { CLAUDE_CODE_OAUTH_TOKEN: 'cl-tok' }, userCredentials: [] } },
        protectedValues: ['cl-tok'],
      });
    });
  });
});
