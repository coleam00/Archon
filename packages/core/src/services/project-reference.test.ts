import { describe, expect, test } from 'bun:test';
import { resolveProjectReference } from './project-reference';

const acmeWeb = { id: 'id-acme', name: 'acme/web' };
const webTools = { id: 'id-tools', name: 'web-tools' };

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
    const twin = { id: 'id-twin', name: 'acme/web' };
    expect(resolveProjectReference([acmeWeb, webTools, twin], 'acme/web')).toEqual({
      kind: 'ambiguous',
      candidates: [acmeWeb, twin],
    });
  });

  test('an id wins over a project whose name equals it', () => {
    const namedLikeId = { id: 'id-other', name: 'id-acme' };
    expect(resolveProjectReference([namedLikeId, acmeWeb], 'id-acme')).toEqual({
      kind: 'found',
      project: acmeWeb,
    });
  });
});
