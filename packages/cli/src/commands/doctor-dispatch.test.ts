import { expect, mock, spyOn, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { clearRegistry, registerProvider } from '@archon/providers';
import { descriptor } from '@archon/providers/claude/descriptor';

mock.module('@archon/core', () => ({
  // No bundled workflows: this test is about dispatch, not workflow selection.
  loadConfig: async () => ({
    assistant: 'fixture',
    assistants: { fixture: {} },
    defaults: { loadDefaultWorkflows: false, loadDefaultCommands: false },
  }),
  pool: { query: async () => [] },
  getDatabaseType: () => 'sqlite',
  getSchemaVersion: async () => null,
  loadGitHubAppConfig: () => null,
  // No stored AI credentials: every vendor runs on its native login.
  listCredentials: async () => [],
  getCredentialStatus: async () => null,
  selectCredential: async (vendor: string) => ({ state: 'native', vendor }),
}));
mock.module('@archon/core/config/config-inspect', () => ({
  inspectConfig: async () => ({ config: { assistant: 'fixture' }, files: [], errors: [] }),
}));
mock.module('@archon/core/db/codebases', () => ({
  findCodebaseByDefaultCwd: async () => null,
  findCodebaseByPathPrefix: async () => null,
  // Credential selection reads a run's codebase through this module.
  getCodebase: async () => null,
}));
const { doctorCommand } = await import('./doctor');
const nativeEnv = process.env;

test('normal doctor dispatch renders registered diagnostics and fails on their failure', async () => {
  const root = mkdtempSync(join(tmpdir(), 'archon-doctor-dispatch-'));
  const savedEnv = { ...process.env };
  const savedCwd = process.cwd();
  const output = spyOn(console, 'log').mockImplementation(() => {});
  const diagnose = mock(async () => ({
    checks: [
      {
        id: 'fixture',
        label: 'Distinctive probe',
        status: 'fail' as const,
        message: 'fixture needs repair',
        remedy: 'repair fixture',
      },
    ],
  }));
  clearRegistry();
  registerProvider({
    id: 'fixture',
    displayName: 'Fixture',
    builtIn: false,
    capabilities: descriptor.capabilities,
    credentials: { kind: 'static', specs: [], vendorFor: () => undefined },
    parseConfig: raw => raw,
    factory: () => ({
      diagnose,
      checkCredential: async () => ({ state: 'not_checked', source: 'native' }),
      listModels: async () => ({ state: 'unsupported' }),
      getType: () => 'fixture',
      getCapabilities: () => descriptor.capabilities,
      async *sendQuery() {
        throw new Error('unused');
      },
    }),
  });
  try {
    process.chdir(root);
    // git stays reachable: the folder-project check runs it, and Windows has no default
    // search path when PATH is gone. Read through the live env, which matches `Path` too.
    const gitEnv = Object.fromEntries(
      (['PATH', 'SYSTEMROOT'] as const).flatMap(key => {
        const value = process.env[key];
        return value === undefined ? [] : [[key, value]];
      })
    );
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, {
      ...gitEnv,
      HOME: root,
      USERPROFILE: root,
      ARCHON_HOME: root,
      ARCHON_TELEMETRY_DISABLED: '1',
    });
    expect(await doctorCommand()).toBe(1);
    expect(diagnose).toHaveBeenCalledTimes(1);
    expect(output.mock.calls.flat().join('\n')).toContain(
      '✗ fixture: Distinctive probe: fixture needs repair Remedy: repair fixture'
    );
    expect(output.mock.calls.flat().join('\n')).toContain('1 check(s) failed');
  } finally {
    clearRegistry();
    output.mockRestore();
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    process.chdir(savedCwd);
    await removeTempTree(root);
  }
});

test('dispatch fixtures preserve the native environment object for Windows PATH lookups', () => {
  expect(process.env === nativeEnv).toBe(true);
});
