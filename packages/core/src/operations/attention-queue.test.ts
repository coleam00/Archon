import { describe, expect, test } from 'bun:test';
import type { Codebase } from '../schemas/codebase';
import { resolveAttentionProject } from './attention-queue';

function codebase(id: string, name: string): Codebase {
  return {
    id,
    name,
    repository_url: null,
    default_cwd: `/repos/${id}`,
    default_branch: null,
    ai_assistant_type: null,
    kind: 'repo',
    commands: {},
    created_at: new Date(),
    updated_at: new Date(),
  };
}

const resolve = (rows: Codebase[], spec: string): ReturnType<typeof resolveAttentionProject> =>
  resolveAttentionProject({ listCodebases: async () => rows }, spec);

describe('resolveAttentionProject', () => {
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
});
