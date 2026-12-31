import { afterEach, describe, expect, test } from 'bun:test';

import {
  beginPiExtensionTurn,
  claimPiExtensionProcessError,
  piExtensionFailureEvidence,
  type PiExtensionTurn,
} from './extension-error-broker';

let openTurn: PiExtensionTurn | undefined;

afterEach(() => {
  openTurn?.close();
  openTurn = undefined;
});

describe('Pi extension process-error broker', () => {
  test.each([
    ['Windows file URL', 'C:\\x\\ext.ts', 'file:///C:/x/ext.ts'],
    ['percent-encoded frame', 'C:\\my extensions\\ext.ts', 'file:///C:/my%20extensions/ext.ts'],
    [
      'percent-encoded loaded URL',
      'file:///C:/my%20extensions/ext.ts',
      'C:\\my extensions\\ext.ts',
    ],
    ['backslash frame', 'C:/x/ext.ts', 'C:\\x\\ext.ts'],
    ['forward-slash frame', 'C:\\x\\ext.ts', 'C:/x/ext.ts'],
    ['loaded file URL', 'file:///C:/x/ext.ts', 'C:\\x\\ext.ts'],
    ['drive-letter case', 'C:/x/ext.ts', 'c:/x/ext.ts'],
    ...['#', ';', '@', '&', '=', '+', '$', ','].flatMap(character => {
      const path = `C:\\extensions\\a${character}b.ts`;
      const url = `file:///C:/extensions/a%${character.charCodeAt(0).toString(16)}b.ts`;
      return [
        [`encoded ${character} frame`, path, url],
        [`encoded ${character} loaded URL`, url, path],
      ];
    }),
    ['literal percent escape', 'C:\\extensions\\a%23b.ts', 'file:///C:/extensions/a%2523b.ts'],
    ['literal encoded space', 'C:\\extensions\\a%20b.ts', 'file:///C:/extensions/a%2520b.ts'],
    [
      'literal malformed percent',
      'C:\\extensions\\100%real.ts',
      'file:///C:/extensions/100%real.ts',
    ],
  ])('routes %s to the turn', (_name, loadedPath, framePath) => {
    openTurn = beginPiExtensionTurn(['C:/x/other.ts', loadedPath]);
    let received: Error | undefined;
    openTurn.onError(error => {
      received = error;
    });
    const error = new Error('timer exploded');
    error.stack = `Error: timer exploded\n    at callback (${framePath}:4:2)`;

    expect(claimPiExtensionProcessError(error)).toBe(true);
    expect(received).toBe(error);
    expect(piExtensionFailureEvidence(error)).toBe(error.stack);
  });

  test('does not decode a literal percent escape in a filesystem path', () => {
    openTurn = beginPiExtensionTurn(['C:\\extensions\\a%20b.ts']);
    const error = new Error('another extension failed');
    error.stack =
      'Error: another extension failed\n    at callback (file:///C:/extensions/a%20b.ts:4:2)';

    expect(claimPiExtensionProcessError(error)).toBe(false);
    expect(() => openTurn?.throwIfFailed()).not.toThrow();
  });

  test('leaves unmatched and unstructured process errors unclaimed', () => {
    openTurn = beginPiExtensionTurn(['/extensions/fake-extension.ts']);
    let received = false;
    openTurn.onError(() => {
      received = true;
    });
    const archonError = new Error('engine bug');
    archonError.stack = 'Error: engine bug\n    at execute (/archon/dag-executor.ts:1:1)';

    expect(claimPiExtensionProcessError(archonError)).toBe(false);
    const messageOnly = new Error('failed in file:///C:/extensions/fake-extension.ts');
    messageOnly.stack = 'Error: failed in /extensions/fake-extension.ts';
    expect(claimPiExtensionProcessError(messageOnly)).toBe(false);
    expect(claimPiExtensionProcessError('plain rejection')).toBe(false);
    expect(received).toBe(false);
  });

  test('stops claiming when the turn closes', () => {
    openTurn = beginPiExtensionTurn(['/extensions/fake-extension.ts']);
    openTurn.close();
    openTurn = undefined;
    const error = new Error('late timer');
    error.stack = 'Error: late timer\n    at callback (/extensions/fake-extension.ts:4:2)';

    expect(claimPiExtensionProcessError(error)).toBe(false);
  });

  test('stops claiming before a successful terminal result is exposed', () => {
    openTurn = beginPiExtensionTurn(['/extensions/fake-extension.ts']);
    openTurn.stopAccepting();
    const error = new Error('late timer');
    error.stack = 'Error: late timer\n    at callback (/extensions/fake-extension.ts:4:2)';

    expect(claimPiExtensionProcessError(error)).toBe(false);
  });

  test('preserves structured Pi extension evidence', () => {
    openTurn = beginPiExtensionTurn(['/extensions/fake-extension.ts']);
    let received: Error | undefined;
    openTurn.onError(error => {
      received = error;
    });

    openTurn.reportStructured({
      extensionPath: '/extensions/fake-extension.ts',
      event: 'tool_call',
      error: 'handler exploded',
      stack: 'Error: handler exploded\n    at handler (/extensions/fake-extension.ts:9:3)',
    });

    expect(received?.message).toContain('/extensions/fake-extension.ts');
    expect(received && piExtensionFailureEvidence(received)).toContain(
      'Error: handler exploded\n    at handler (/extensions/fake-extension.ts:9:3)'
    );
  });

  test.each([
    ['/extensions', '/extensions'],
    ['/extensions', 'file:///extensions'],
    ['C:\\extensions', 'file:///c:/extensions'],
  ])(
    'a loaded path under %s does not claim a sibling file or directory',
    (loadedRoot, frameRoot) => {
      openTurn = beginPiExtensionTurn([`${loadedRoot}/ext.ts`, `${loadedRoot}/bench`]);
      const unrelated = new Error('other file');
      unrelated.stack =
        `Error: other file\n    at callback (${frameRoot}/ext.tsx:4:2)\n` +
        `    at timer (${frameRoot}/bench-two/index.ts:1:1)`;
      expect(claimPiExtensionProcessError(unrelated)).toBe(false);

      const inDir = new Error('dir helper');
      inDir.stack = `Error: dir helper\n    at helper (${frameRoot}/bench/lib/util.ts:2:1)`;
      expect(claimPiExtensionProcessError(inDir)).toBe(true);
    }
  );
});
