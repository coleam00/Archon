/** What a forge call outside a run does with the App's answers; the token itself is `auth.test.ts`'s. */
import { expect, test } from 'bun:test';
import type { ForgeResponse } from '@archon/forge/operations';
import { githubAppForgeCredential } from './forge-credential';
import { GitHubError } from './github-client';
import type { IGitHubAppAuthProvider } from './types';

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

test.each([
  ['refused', 2],
  ['outcome_unknown', 1],
] as const)('a write GitHub answered 401 as %s is sent %i time(s)', async (outcome, sends) => {
  let sent = 0;
  // The provider's rule in short: one more call after a 401.
  const app = appWith(async (_owner, _repo, call) => {
    try {
      return await call('first');
    } catch {
      return call('second');
    }
  });
  const answer = await app.withToken(repo, async () => {
    sent += 1;
    return unauthorizedWrite(outcome);
  });
  expect(sent).toBe(sends);
  expect(answer).toEqual({ response: unauthorizedWrite(outcome) });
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
