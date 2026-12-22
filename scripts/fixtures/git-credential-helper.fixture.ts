import { test } from 'bun:test';
import { GIT_CREDENTIAL_ENV_KEY, GIT_CREDENTIAL_PORT_ENV } from '@archon/paths/github-token-env';

// Reports the credential helpers git sees in a test process, and whether it runs automatic
// maintenance, and the engine git credential env it inherits, for test-preload.test.ts.
test('reports the credential config git sees', () => {
  const read = (args: string[]): string =>
    Bun.spawnSync(['git', 'config', ...args], { stdout: 'pipe' })
      .stdout.toString()
      .trim();
  // `--get-regexp` exits 1 when nothing matches, so only its output counts.
  const credentialConfig = read(['--show-scope', '--get-regexp', '^credential\\.']);
  const maintenanceAuto = read(['--get', 'maintenance.auto']);
  const engineGitCredential = {
    [GIT_CREDENTIAL_ENV_KEY]: process.env[GIT_CREDENTIAL_ENV_KEY] ?? null,
    [GIT_CREDENTIAL_PORT_ENV]: process.env[GIT_CREDENTIAL_PORT_ENV] ?? null,
  };
  console.log(JSON.stringify({ credentialConfig, maintenanceAuto, engineGitCredential }));
});
