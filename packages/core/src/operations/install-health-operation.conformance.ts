/**
 * The install health operation's conformance fixture: every surface reports a stored login its
 * vendor no longer accepts, and says of the checks it cannot make that they were not made.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { clearRegistry, getRegisteredProviders, registerProvider } from '@archon/providers';
import type { DoctorReport } from '../doctor/report';
import type { ConformanceHost } from './operation.conformance';

export function installHealthConformance(host: ConformanceHost): void {
  describe('install health', () => {
    const SECRET = 'conformance-refresh-token-value';
    let named: typeof import('../db/named-credentials');
    let registered: ReturnType<typeof getRegisteredProviders>;
    let network: { mockRestore(): void };
    let probed: Record<string, string | undefined>;

    beforeEach(async () => {
      named = await import('../db/named-credentials');
      // The maintained providers would start their programs on this machine.
      registered = getRegisteredProviders();
      clearRegistry();
      // Set in a developer's environment, each would send a probe of its own.
      const { SLACK_BOT_TOKEN, ARCHON_PUBLIC_URL } = process.env;
      probed = { SLACK_BOT_TOKEN, ARCHON_PUBLIC_URL };
      for (const key of Object.keys(probed)) process.env[key] = '';
      // The vendor rejects the grant; any other request is the surface's own.
      const { fetch } = globalThis;
      const rejectsGrant = async (
        input: string | URL | Request,
        init?: RequestInit
      ): Promise<Response> =>
        (input instanceof Request ? input.url : String(input)).startsWith(
          'https://platform.claude.com/'
        )
          ? Response.json({ error: 'invalid_grant' }, { status: 400 })
          : fetch(input, init);
      network = spyOn(globalThis, 'fetch').mockImplementation(
        Object.assign(rejectsGrant, { preconnect: fetch.preconnect })
      );
      await named.saveCredential({
        vendor: 'anthropic',
        name: 'expired',
        kind: 'oauth',
        oauthCreds: { type: 'oauth', access: `access-${SECRET}`, refresh: SECRET, expires: 1 },
      });
      // The install spends it, so only the rejected refresh can fail the check.
      await named.setDefault({
        vendor: 'anthropic',
        projectKey: null,
        name: 'expired',
        setBy: 'operator',
      });
    });

    afterEach(async () => {
      network.mockRestore();
      await named.clearDefault('anthropic', null);
      await named.removeCredential('anthropic', 'expired');
      for (const [key, value] of Object.entries(probed))
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      for (const provider of registered) registerProvider(provider);
    });

    test('an expired login is a failed check, and what needs a folder is not checked', async () => {
      const outcome = await host.call('installHealth', {});
      expect(outcome).toMatchObject({
        ok: true,
        result: { healthy: false, version: expect.stringMatching(/./) },
      });
      const { checks } = (outcome as { result: DoctorReport }).result;
      expect(checks).toContainEqual({
        check: 'ai-credentials',
        label: 'AI credentials',
        status: 'fail',
        message: expect.stringContaining('archon ai login anthropic --name expired'),
      });
      expect(
        checks.filter(({ status }) => status === 'not_checked').map(({ check }) => check)
      ).toEqual(['target-repo-env', 'project-files', 'folder-project', 'archon-skill']);
      expect(JSON.stringify(outcome)).not.toContain(SECRET);
    });
  });
}
