import { test } from 'bun:test';

// Reports the credential helpers git sees in a test process, and whether it runs automatic
// maintenance, for test-preload.test.ts.
test('reports the credential config git sees', () => {
  const read = (args: string[]): string =>
    Bun.spawnSync(['git', 'config', ...args], { stdout: 'pipe' })
      .stdout.toString()
      .trim();
  // `--get-regexp` exits 1 when nothing matches, so only its output counts.
  const credentialConfig = read(['--show-scope', '--get-regexp', '^credential\\.']);
  const maintenanceAuto = read(['--get', 'maintenance.auto']);
  console.log(JSON.stringify({ credentialConfig, maintenanceAuto }));
});
