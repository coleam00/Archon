/**
 * The credential operations' conformance fixtures: every surface (core called directly, the
 * CLI, HTTP) runs them through its own transport, from `runOperatorConformance`, and must
 * return the same result, or the same refusal, for the same input. Who may set a default is
 * the table's to check, from its declaration (`operator-permissions.conformance`).
 */
import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { CredentialRefusal } from './credential-operations';
import type { ConformanceHost, SurfaceOutcome } from './operation.conformance';

/** The credential operations' fixtures, over the install `host` opens. */
export function credentialConformance(host: ConformanceHost): void {
  describe('credential operations', () => {
    const { call } = host;
    let named: typeof import('../db/named-credentials');

    beforeAll(async () => {
      // Loaded only now, so the database it opens is the scratch home's.
      named = await import('../db/named-credentials');
      // Which vendors are known comes from the registered providers.
      (await import('@archon/providers/in-process')).registerInProcessProviders();
    });

    // The install is shared with every other fixture: nothing a credential fixture sets outlives it.
    afterEach(async () => {
      for (const entry of await named.listDefaults())
        await named.clearDefault(entry.vendor, entry.projectKey);
      for (const entry of await named.listCredentials())
        await named.removeCredential(entry.vendor, entry.name);
    });

    const refused = (code: CredentialRefusal['code']): SurfaceOutcome => ({
      ok: false,
      refusal: { code, message: expect.any(String) } as CredentialRefusal,
    });

    const stored = async (name: string, vendor = 'anthropic'): Promise<void> =>
      named.saveCredential({ vendor, name, kind: 'api_key', apiKey: `key-${name}` });

    test('refuses a vendor no provider knows', async () => {
      expect(await call('credentialUse', { vendor: 'nope', name: 'work' })).toEqual(
        refused('unknown_vendor')
      );
    });

    test('refuses a name no credential is stored under', async () => {
      expect(await call('credentialUse', { vendor: 'anthropic', name: 'work' })).toEqual(
        refused('unknown_credential')
      );
    });

    test('refuses a name and a clear together, or neither', async () => {
      await stored('work');
      expect(
        await call('credentialUse', { vendor: 'anthropic', name: 'work', clear: true })
      ).toEqual(refused('input_invalid'));
      expect(await call('credentialUse', { vendor: 'anthropic' })).toEqual(
        refused('input_invalid')
      );
    });

    test("sets the install's and a project's default, and lists both", async () => {
      await stored('work');
      await stored('client');
      const install = await call('credentialUse', { vendor: 'claude', name: 'work' });
      expect(install).toEqual({
        ok: true,
        result: {
          vendor: 'anthropic',
          projectKey: null,
          default: expect.objectContaining({ vendor: 'anthropic', projectKey: null, name: 'work' }),
          previous: null,
        },
      });
      const project = await call('credentialUse', {
        vendor: 'anthropic',
        name: 'client',
        project: 'conformance',
      });
      expect(project).toMatchObject({ ok: true, result: { previous: null } });
      const projectKey = (project as { result: { projectKey: string } }).result.projectKey;
      expect(typeof projectKey).toBe('string');

      const listed = await call('credentialList', {});
      expect(listed).toEqual({
        ok: true,
        result: {
          credentials: [
            { vendor: 'anthropic', name: 'client', kind: 'api_key' },
            { vendor: 'anthropic', name: 'work', kind: 'api_key' },
          ],
          defaults: expect.arrayContaining([
            expect.objectContaining({
              projectKey: null,
              projectName: null,
              name: 'work',
              missing: false,
            }),
            expect.objectContaining({
              projectKey,
              projectName: 'conformance',
              name: 'client',
              missing: false,
            }),
          ]),
        },
      });
    });

    test('the list names each default beside a project whose stored path is not absolute', async () => {
      const { createCodebase, deleteCodebase } = await import('../db/codebases');
      const { getDatabase } = await import('../db/connection');
      const broken = await createCodebase({
        name: 'broken-path',
        default_cwd: join(host.home, 'broken-path'),
      });
      try {
        await getDatabase().query(
          "UPDATE remote_agent_codebases SET default_cwd = 'code/broken' WHERE id = $1",
          [broken.id]
        );
        await stored('work');
        await call('credentialUse', { vendor: 'anthropic', name: 'work', project: 'conformance' });
        expect(await call('credentialList', {})).toMatchObject({
          ok: true,
          result: { defaults: [{ projectName: 'conformance', name: 'work' }] },
        });
      } finally {
        await deleteCodebase(broken.id);
      }
    });

    test('a default whose credential was removed stays, marked missing; clearing it says what it was', async () => {
      await stored('work');
      await call('credentialUse', { vendor: 'anthropic', name: 'work' });
      await named.removeCredential('anthropic', 'work');
      expect(await call('credentialList', {})).toMatchObject({
        ok: true,
        result: { credentials: [], defaults: [{ name: 'work', missing: true }] },
      });
      expect(await call('credentialUse', { vendor: 'anthropic', clear: true })).toEqual({
        ok: true,
        result: { vendor: 'anthropic', projectKey: null, default: null, previous: 'work' },
      });
    });
  });
}
