import { describe, expect, mock, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import { parseGitHubHost } from '@archon/git';
import { registerGitCredentialRoute } from './git-credential-route';

function serve(webUrl: string) {
  const host = parseGitHubHost(webUrl);
  if (!host) throw new Error('bad fixture host');
  const getInstallationToken = mock(async (owner: string, repo: string) => `ghs_${owner}_${repo}`);
  const app = new OpenAPIHono();
  registerGitCredentialRoute(app, { getGitHubHost: () => host, getInstallationToken });
  const ask = (body: unknown) =>
    app.request('/internal/git-credential', { method: 'POST', body: JSON.stringify(body) });
  return { ask, getInstallationToken };
}

describe('/internal/git-credential', () => {
  test('answers for the configured Enterprise host and refuses every other host', async () => {
    const { ask, getInstallationToken } = serve('https://github.example.com:8443');
    const answered = await ask({
      protocol: 'https',
      host: 'GitHub.example.com:8443',
      path: 'acme/demo.git',
    });
    expect(answered.status).toBe(200);
    expect(await answered.json()).toEqual({ token: 'ghs_acme_demo' });

    for (const [protocol, host] of [
      ['https', 'github.com'],
      ['https', 'github.example.com'],
      ['http', 'github.example.com:8443'],
      ['https', 'evil.example.com:8443'],
    ]) {
      const refused = await ask({ protocol, host, path: 'acme/demo' });
      expect(refused.status).toBe(400);
    }
    // A request without a protocol is refused rather than assumed to be https.
    expect((await ask({ host: 'github.example.com:8443', path: 'acme/demo' })).status).toBe(400);
    expect(getInstallationToken).toHaveBeenCalledTimes(1);
  });

  test('with no GITHUB_URL, answers for github.com only', async () => {
    const { ask } = serve('https://github.com');
    expect((await ask({ protocol: 'https', host: 'github.com', path: 'acme/demo' })).status).toBe(
      200
    );
    expect(
      (await ask({ protocol: 'https', host: 'github.example.com', path: 'acme/demo' })).status
    ).toBe(400);
  });
});
