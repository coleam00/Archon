/**
 * The project variable operations' conformance fixtures: every surface runs them through its
 * own transport, from `runOperatorConformance`. Who may change a variable is the table's admin
 * check, proven for every admin entry by `operator-permissions.conformance`. The list and unset
 * cases store their variables directly, so they run on a surface a model reads too.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { ConformanceHost } from './operation.conformance';

export function projectEnvConformance(host: ConformanceHost): void {
  describe('project variable operations', () => {
    const { call } = host;
    const value = 'line one\nline two\n';
    let store: typeof import('../db/env-vars');
    let project: { id: string; name: string };

    beforeAll(async () => {
      // Loaded only now, so the database they open is the scratch home's.
      store = await import('../db/env-vars');
      const { createCodebase } = await import('../db/codebases');
      const { id, name } = await createCodebase({
        name: 'variables',
        default_cwd: join(host.home, 'variables'),
      });
      project = { id, name };
    });

    // A surface a model reads does not offer set: it takes the secret itself.
    if (!host.transcribed) {
      test('set stores the value exactly, replaces an earlier one, and answers without it', async () => {
        await store.setCodebaseEnvVar(project.id, 'SET', 'earlier');
        expect(await call('projectEnvSet', { project: 'variables', name: 'SET', value })).toEqual({
          ok: true,
          result: { project, name: 'SET' },
        });
        expect((await store.getCodebaseEnvVars(project.id)).SET).toBe(value);
      });

      test('set refuses a value or a name no environment takes, and an empty value, and stores none', async () => {
        await store.setCodebaseEnvVar(project.id, 'KEPT', 'kept');
        for (const given of [
          { name: 'KEPT', value: '' },
          { name: 'KEPT', value: 's\0e\0c\0r\0e\0t\0' },
          { name: 'NOT-A-NAME', value },
          { name: '1ST', value },
        ])
          expect(await call('projectEnvSet', { project: 'variables', ...given })).toMatchObject({
            ok: false,
            refusal: { code: 'input_invalid' },
          });
        const stored = await store.getCodebaseEnvVars(project.id);
        expect(stored.KEPT).toBe('kept');
        expect(Object.keys(stored)).not.toContain('NOT-A-NAME');
      });
    }

    test('list answers with names, and unset removes one variable once', async () => {
      const { id } = project;
      for (const name of await store.listCodebaseEnvVarNames(id))
        await store.deleteCodebaseEnvVar(id, name);
      await store.setCodebaseEnvVar(id, 'SECOND', value);
      // A name set would refuse, stored before names were checked.
      await store.setCodebaseEnvVar(id, 'FIRST-OLD', value);
      expect(await call('projectEnvList', { project: 'variables' })).toEqual({
        ok: true,
        result: { project, names: ['FIRST-OLD', 'SECOND'] },
      });

      const unset = { project: 'variables', name: 'FIRST-OLD' };
      expect(await call('projectEnvUnset', unset)).toEqual({
        ok: true,
        result: { project, name: 'FIRST-OLD' },
      });
      expect(await store.getCodebaseEnvVars(id)).toEqual({ SECOND: value });
      expect(await call('projectEnvUnset', unset)).toMatchObject({
        ok: false,
        refusal: { code: 'unknown_variable' },
      });
    });
  });
}
