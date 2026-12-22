import { describe, expect, test } from 'bun:test';
import { projectKeyForCodebase } from '@archon/paths/archon-paths';
import type { Codebase } from '../schemas/codebase';
import { unknownProjectMessage } from '../services/project-reference';
import { projectRefForCodebase, type RegisteredProjectRef } from './attention-queue';
import { resolveTargetProject } from './run-target';

function codebase(id: string, name: string): Codebase {
  return {
    id,
    name,
    repository_url: null,
    default_cwd: `/repos/${id}`,
    storage_key: null,
    default_branch: null,
    ai_assistant_type: null,
    kind: 'repo',
    commands: {},
    created_at: new Date(),
    updated_at: new Date(),
  };
}

/** The project `spec` names among `rows`, or its refusal's message thrown. */
async function resolve(rows: Codebase[], spec: string): Promise<RegisteredProjectRef> {
  const resolved = await resolveTargetProject({ listCodebaseClaims: async () => rows }, spec);
  if (!resolved.ok) throw new Error(resolved.refusal.message);
  return resolved.project;
}

describe('what a project spec names (projectRefOf, through resolveTargetProject)', () => {
  const acmeWeb = codebase('acme-web-id', 'acme/web');
  const webTools = codebase('web-tools-id', 'web-tools');

  test('a part of a name matches no project', async () => {
    await expect(resolve([acmeWeb, webTools], 'web')).rejects.toThrow("No project matches 'web'");
  });

  test.each([
    ['acme/web', 'acme-web-id'],
    ['web-tools', 'web-tools-id'],
  ])('%s resolves to its own registered project', async (spec, id) => {
    expect((await resolve([acmeWeb, webTools], spec)).codebaseId).toBe(id);
  });

  test('a shared name is refused, naming both ids', async () => {
    const twin = codebase('twin-id', 'acme/web');
    const refusal = resolve([acmeWeb, twin], 'acme/web');
    await expect(refusal).rejects.toThrow('acme-web-id');
    await expect(refusal).rejects.toThrow('twin-id');
  });

  test('an id selects one of two rows that share a name', async () => {
    const twin = codebase('twin-id', 'acme/web');
    expect((await resolve([acmeWeb, twin], 'twin-id')).codebaseId).toBe('twin-id');
  });

  test('a registered project key names its codebase, even where it differs from the name', async () => {
    const key = projectRefForCodebase(webTools).key;
    expect(key).not.toBe('web-tools');
    expect(await resolve([acmeWeb, webTools], key)).toMatchObject({
      key,
      name: 'web-tools',
      codebaseId: 'web-tools-id',
    });
  });

  test('a project key two codebases share is refused, naming both ids', async () => {
    const tools = { ...webTools, default_cwd: '/a/tools' };
    const other = { ...codebase('other-id', 'other-tools'), default_cwd: '/b/tools' };
    const key = projectRefForCodebase(tools).key;
    expect(projectRefForCodebase(other).key).toBe(key);
    const refusal = resolve([tools, other], key);
    await expect(refusal).rejects.toThrow('web-tools-id');
    await expect(refusal).rejects.toThrow('other-id');
  });

  describe('beside a project whose stored path is not absolute', () => {
    const relative = { ...codebase('broken-id', 'broken'), default_cwd: 'code/broken' };
    const dot = { ...codebase('dot-id', 'dot'), default_cwd: '.' };

    test('another project resolves by id, name and key', async () => {
      const key = projectRefForCodebase(webTools).key;
      for (const spec of [webTools.id, webTools.name, key])
        expect((await resolve([relative, dot, webTools], spec)).codebaseId).toBe(webTools.id);
    });

    test('a name it shares with another project is ambiguous, naming both ids', async () => {
      const refusal = resolve([{ ...relative, name: 'web-tools' }, webTools], 'web-tools');
      await expect(refusal).rejects.toThrow('broken-id');
      await expect(refusal).rejects.toThrow('web-tools-id');
    });

    test("this process's directory is no project's key, and a project without one refuses with its repair", async () => {
      const here = projectKeyForCodebase(dot, dot.default_cwd);
      expect(here).toStartWith('@cwd/');
      await expect(resolve([dot, webTools], here)).rejects.toThrow(
        unknownProjectMessage(here, { byKey: true })
      );
      await expect(resolve([dot, webTools], dot.id)).rejects.toThrow('archon project move');
    });
  });

  test('a project key no codebase has is refused, as a name nothing has is', async () => {
    await expect(resolve([acmeWeb, webTools], 'acem/web')).rejects.toThrow(
      unknownProjectMessage('acem/web', { byKey: true })
    );
  });
});
