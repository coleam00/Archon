import { describe, expect, test } from 'bun:test';
import { projectKeyForCodebase } from '@archon/paths/archon-paths';
import type { StoredProjectIdentity } from '@archon/workflows/project-ref';
import { resolveProjectReference } from './project-reference';

/** A repository project registered as `acme/<id>`, so its key is that whatever its name is. */
const project = (id: string, name: string): StoredProjectIdentity => ({
  id,
  name,
  kind: 'repo',
  default_cwd: `/repos/${id}`,
  storage_key: `acme/${id}`,
});
const acmeWeb = project('id-acme', 'acme/web');
const webTools = project('id-tools', 'web-tools');

describe('resolveProjectReference', () => {
  test('an id resolves', () => {
    expect(resolveProjectReference([acmeWeb, webTools], 'id-tools')).toEqual({
      kind: 'found',
      project: webTools,
    });
  });

  test('each exact name resolves to its own project', () => {
    expect(resolveProjectReference([acmeWeb, webTools], 'acme/web')).toEqual({
      kind: 'found',
      project: acmeWeb,
    });
    expect(resolveProjectReference([acmeWeb, webTools], 'web-tools')).toEqual({
      kind: 'found',
      project: webTools,
    });
  });

  test('a suffix, prefix or case variant of a name is not found', () => {
    for (const spec of ['web', 'Acme/Web', 'acme', 'tools'])
      expect(resolveProjectReference([acmeWeb, webTools], spec)).toEqual({ kind: 'not_found' });
  });

  test('a name two projects share is ambiguous with both candidates', () => {
    const twin = project('id-twin', 'acme/web');
    expect(resolveProjectReference([acmeWeb, webTools, twin], 'acme/web')).toEqual({
      kind: 'ambiguous',
      candidates: [acmeWeb, twin],
    });
  });

  test('a renamed project is found by the key it registered with', () => {
    expect(resolveProjectReference([acmeWeb, webTools], 'acme/id-tools')).toEqual({
      kind: 'found',
      project: webTools,
    });
  });

  test("one project's name that is another's key is ambiguous with both candidates", () => {
    const clash = project('id-clash', 'acme/id-tools');
    expect(resolveProjectReference([acmeWeb, webTools, clash], 'acme/id-tools')).toEqual({
      kind: 'ambiguous',
      candidates: [webTools, clash],
    });
  });

  test('an id wins over projects whose name or key equals it', () => {
    const namedLikeId = project('id-other', 'id-acme');
    const keyedLikeId = { ...project('id-third', 'third'), storage_key: 'acme/one' };
    const owner = project('acme/one', 'owner');
    expect(resolveProjectReference([namedLikeId, acmeWeb], 'id-acme')).toEqual({
      kind: 'found',
      project: acmeWeb,
    });
    expect(resolveProjectReference([keyedLikeId, owner], 'acme/one')).toEqual({
      kind: 'found',
      project: owner,
    });
  });

  test('a project with no key is found by id and name, and matches no text by key', () => {
    const keyless = { ...project('id-dot', 'dot'), default_cwd: '.', storage_key: null };
    for (const spec of ['id-dot', 'dot'])
      expect(resolveProjectReference([keyless], spec)).toEqual({ kind: 'found', project: keyless });
    // The key a run in this process's directory would have.
    const here = projectKeyForCodebase(keyless, keyless.default_cwd);
    expect(resolveProjectReference([keyless], here)).toEqual({ kind: 'not_found' });
  });
});
