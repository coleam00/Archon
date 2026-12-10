import { describe, expect, test } from 'bun:test';
import { resolveInstallKind } from './install-kind';

const binary = (execPath: string, env: NodeJS.ProcessEnv = {}) =>
  resolveInstallKind({ env, execPath, isBinary: true });

describe('resolveInstallKind', () => {
  test("a binary in Homebrew's Cellar for the archon formula is homebrew", () => {
    expect(binary('/opt/homebrew/Cellar/archon/0.9.1/bin/archon')).toBe('homebrew');
    expect(binary('/home/linuxbrew/.linuxbrew/Cellar/archon/0.9.1_1/bin/archon')).toBe('homebrew');
  });

  test('any other binary is the quick installer, also in a container', () => {
    expect(binary('/Users/op/.local/bin/archon')).toBe('quick-installer');
    expect(binary('/opt/homebrew/Cellar/other/1.0/bin/archon')).toBe('quick-installer');
    expect(binary('C:\\Users\\op\\.archon\\bin\\archon.exe')).toBe('quick-installer');
    expect(binary('/usr/local/bin/archon', { ARCHON_INSTALL_KIND: 'docker' })).toBe(
      'quick-installer'
    );
  });

  test("the source tree is docker only under the image's marker", () => {
    const source = { execPath: '/usr/local/bin/bun', isBinary: false };
    expect(resolveInstallKind({ ...source, env: { ARCHON_INSTALL_KIND: 'docker' } })).toBe(
      'docker'
    );
    // The home marker alone, as compose or a hand-written container sets it, is not the image.
    expect(resolveInstallKind({ ...source, env: { ARCHON_DOCKER: 'true' } })).toBe('source');
    expect(resolveInstallKind({ ...source, env: {} })).toBe('source');
  });
});
