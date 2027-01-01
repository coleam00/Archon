/** What a forge call outside a run does with the App's answers; the token itself is `auth.test.ts`'s. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { ForgeResponse } from '@archon/forge/operations';
import { githubAppForgeCredential } from './forge-credential';
import { GitHubError } from './github-client';
import type { IGitHubAppAuthProvider } from './types';

// The App serves the host GITHUB_URL names, which the machine may set to another.
const inherited = process.env.GITHUB_URL;
beforeAll(() => {
  process.env.GITHUB_URL = 'https://github.com';
});
afterAll(() => {
  if (inherited === undefined) delete process.env.GITHUB_URL;
  else process.env.GITHUB_URL = inherited;
});

const repo = { host: 'github.com', path: 'acme/widget' };

/** The App with `withRepositoryToken` as given, as the credential for github.com. */
function appWith(withRepositoryToken: IGitHubAppAuthProvider['withRepositoryToken']) {
  const provider = { slug: 'test-app', withRepositoryToken } as IGitHubAppAuthProvider;
  const app = githubAppForgeCredential(() => provider)('github.com');
  if (!app) throw new Error('the App serves github.com');
  return app;
}

/** A 401 on a comment write whose outcome is `outcome`. */
const unauthorizedWrite = (outcome: 'refused' | 'outcome_unknown'): ForgeResponse => ({
  operationId: 'write',
  ok: false,
  error: { kind: 'authorization', message: 'Bad credentials', status: 401 },
  mutation: { op: 'workitem.close', target: { repo, number: 1 }, outcome },
});

/** What the provider's 401 handling (`auth.test.ts`) gets from a write answered 401: a throw, or the answer. */
async function seenByProvider(outcome: 'refused' | 'outcome_unknown'): Promise<unknown> {
  let seen: unknown;
  const app = appWith(async (_owner, _repo, call) => {
    try {
      const answer = await call('token');
      seen = answer;
      return answer;
    } catch (error) {
      seen = error;
      throw error;
    }
  });
  const response = unauthorizedWrite(outcome);
  expect(await app.withToken(repo, async () => response)).toEqual({ response });
  return seen;
}

test('a refused write answered 401 reaches the provider as a 401, so it may be sent again', async () => {
  const seen = await seenByProvider('refused');
  expect(seen).toBeInstanceOf(GitHubError);
  expect(seen).toHaveProperty('status', 401);
});

test('a write answered 401 that may have applied something reaches the provider as its answer', async () => {
  expect(await seenByProvider('outcome_unknown')).toEqual(unauthorizedWrite('outcome_unknown'));
});

test('a token GitHub could not issue for now stays a temporary failure', async () => {
  const app = appWith(async () => {
    throw new GitHubError({ kind: 'unavailable', message: 'HTTP 502', status: 502 });
  });
  expect(await app.withToken(repo, async () => unauthorizedWrite('refused'))).toMatchObject({
    error: { kind: 'unavailable' },
  });
});

test('the App serves only its own GitHub host, whatever port names it', () => {
  const serves = githubAppForgeCredential(() => ({ slug: 'a' }) as IGitHubAppAuthProvider);
  expect(serves('github.com:443')?.source).toBe('GitHub App a');
  expect(serves('ghe.example.test')).toBeUndefined();
});
