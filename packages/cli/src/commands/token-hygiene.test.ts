/**
 * Token hygiene for the CLI's GitHub token paths: `archon setup` for GitHub and
 * `archon auth github`. The server package's `token-hygiene.test.ts` holds every other
 * path and says what is checked and why; this file is split off only because the server
 * package does not depend on the CLI. Both use the harness in `@archon/paths/test-utils`.
 *
 * A new CLI token source registers with the redactor and gets a case here, with no
 * token-absence assertion of its own.
 *
 * `setup-env.ts` has no case of its own: it builds and parses `.env` text without printing,
 * and every setup case below writes and reads `.env` files through it.
 */
import { afterAll, beforeAll, describe, spyOn, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as prompts from '@clack/prompts';
import {
  assertTokenAbsent,
  type CapturedOutput,
  captureOutput,
  errorText,
  type GitHubTokenForm,
  githubTokenSentinel,
  removeTempTree,
} from '@archon/paths/test-utils';
import { captureCli } from '../test-support/command';
import { GitHubSetupFixture } from './setup-github-fixture';
import { serializeEnv } from './setup-env';

const fixture = new GitHubSetupFixture();

let root: string;
let fetchStub: { mockRestore(): void };
/** A GitHub Enterprise host that exists only in the `fetch` stub. */
const GITHUB_URL = 'http://github.hygiene.test';
/** What the fake GitHub's `/user` answers after the device flow. */
let profile: 'ok' | 'refuse' = 'ok';
/** The token the fake device flow grants. */
let granted = '';

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'cli-token-hygiene-'));
  // GitHub's device flow and `/user`, answered in process: no listener, no network.
  const answer = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request =
      input instanceof Request ? new Request(input, init) : new Request(String(input), init);
    const { pathname } = new URL(request.url);
    if (pathname === '/login/device/code') {
      return Response.json({
        device_code: 'device',
        user_code: 'ABCD-EFGH',
        verification_uri: `${GITHUB_URL}/device`,
        expires_in: 900,
        interval: 1,
      });
    }
    if (pathname === '/login/oauth/access_token') {
      return Response.json({ access_token: granted, token_type: 'bearer', scope: '' });
    }
    if (pathname === '/api/v3/user' && profile === 'ok') {
      return Response.json({ login: 'octo', id: 7, name: 'Octo', email: null });
    }
    // A refusal that echoes the credential it was sent.
    return Response.json(
      { message: `Bad credentials: ${request.headers.get('authorization')}` },
      { status: 401 }
    );
  };
  fetchStub = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(answer, { preconnect: globalThis.fetch.preconnect })
  );
});

afterAll(async () => {
  fetchStub.mockRestore();
  await removeTempTree(root);
});

/** A check about the branch itself; its message never carries a captured value. */
function must(condition: boolean, what: string): void {
  if (!condition) throw new Error(`expected ${what}`);
}

interface Branch {
  forms: readonly GitHubTokenForm[];
  run(token: string, form: GitHubTokenForm, captured: CapturedOutput): Promise<void>;
}

const PAT_FORMS = ['GH_TOKEN', 'GITHUB_TOKEN'] as const;

/** `archon auth github` against the fake GitHub, with per-user GitHub on. */
function authGithub() {
  const home = mkdtempSync(join(root, 'home-'));
  return captureCli(['auth', 'github'], {
    ARCHON_HOME: home,
    GITHUB_URL,
    GITHUB_APP_ID: '123',
    GITHUB_APP_CLIENT_ID: 'Iv1.hygiene',
    TOKEN_ENCRYPTION_KEY: 'a'.repeat(64),
    ARCHON_USER_ID: 'hygiene-operator',
  });
}

const PATHS: { name: string; branches: Record<string, Branch> }[] = [
  {
    name: 'setup github',
    branches: {
      'PAT entered': {
        forms: ['GH_TOKEN'],
        run: async token => {
          fixture.authMode = 'pat';
          fixture.pat = token;
          must((await fixture.run()) === 0, 'setup to finish');
          must(fixture.read().GH_TOKEN === token, 'the PAT saved');
        },
      },
      'App refused beside an inherited PAT': {
        forms: PAT_FORMS,
        run: async (token, form) => {
          fixture.inheritedEnv = { [form]: token };
          must((await fixture.run()) !== 0, 'setup to refuse');
        },
      },
      'saved PAT beside a partial App refused': {
        forms: PAT_FORMS,
        run: async (token, form) => {
          fixture.setupMode = 'add';
          writeFileSync(
            fixture.target,
            serializeEnv({ [form]: token, WEBHOOK_SECRET: 'w', GITHUB_APP_ID: 'partial' })
          );
          const platforms = spyOn(prompts, 'multiselect').mockResolvedValue([]);
          try {
            must((await fixture.run()) === 1, 'setup to refuse');
          } finally {
            platforms.mockRestore();
          }
        },
      },
      'App replaces a saved PAT': {
        forms: PAT_FORMS,
        run: async (token, form) => {
          writeFileSync(fixture.target, serializeEnv({ [form]: token, WEBHOOK_SECRET: 'w' }));
          must((await fixture.run()) === 0, 'setup to finish');
          must(fixture.read()[form] === undefined, 'the PAT removed');
        },
      },
      'PAT replaces an App': {
        forms: ['GH_TOKEN'],
        run: async token => {
          fixture.authMode = 'pat';
          fixture.pat = token;
          writeFileSync(
            fixture.target,
            serializeEnv({ GITHUB_APP_ID: '999', GITHUB_APP_PRIVATE_KEY_PATH: fixture.keyPath })
          );
          must((await fixture.run()) === 0, 'setup to finish');
          must(fixture.read().GITHUB_APP_ID === undefined, 'the App removed');
        },
      },
    },
  },
  {
    name: 'auth github',
    branches: {
      'per-user GitHub disabled': {
        forms: PAT_FORMS,
        run: async (token, form, captured) => {
          const result = await captureCli(['auth', 'github'], {
            ARCHON_HOME: mkdtempSync(join(root, 'home-')),
            [form]: token,
          });
          captured.record(result.output);
          must(result.status === 1, 'a refusal');
        },
      },
      'device flow connects': {
        forms: ['user'],
        run: async (token, _form, captured) => {
          granted = token;
          profile = 'ok';
          const result = await authGithub();
          captured.record(result.output);
          must(result.status === 0, 'a connection');
        },
      },
      'device flow profile read refused, echoing the token': {
        forms: ['user'],
        run: async (token, _form, captured) => {
          granted = token;
          profile = 'refuse';
          const result = await authGithub();
          captured.record(result.output);
          must(result.status === 1, 'a failure');
        },
      },
    },
  },
];

const CASES = PATHS.flatMap(path =>
  Object.entries(path.branches).flatMap(([branch, { forms, run }]) =>
    forms.map(form => ({ where: `${path.name} [${form}, ${branch}]`, form, run }))
  )
);

describe('no CLI GitHub token path prints a token', () => {
  test.each(CASES)('$where', async ({ where, form, run }) => {
    const token = githubTokenSentinel(form, where);
    const captured = captureOutput();
    let failure: unknown;
    try {
      await run(token, form, captured);
    } catch (error) {
      captured.record(errorText(error));
      failure = error;
    } finally {
      captured.restore();
    }
    // The setup wizard's notes and log lines, which the fixture keeps instead of printing.
    captured.record(fixture.output.join('\n'));
    assertTokenAbsent(captured, token, where);
    // The token is not in the failure: the check above would have thrown first.
    if (failure) throw failure;
  });
});
