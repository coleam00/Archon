import { expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { clearRegistry, registerProvider } from '@archon/providers';
import { descriptor } from '@archon/providers/claude/descriptor';

const loadConfig = mock(async (_cwd?: string) => ({
  assistant: 'fixture',
  assistants: { fixture: {} },
  // No bundled workflows: these tests are about dispatch, not workflow selection.
  defaults: { loadDefaultWorkflows: false, loadDefaultCommands: false },
}));
const inspectConfig = mock(async (_cwd?: string) => ({
  config: { assistant: 'fixture' },
  files: [],
  errors: [],
}));
mock.module('@archon/core', () => ({
  loadConfig,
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
  inspectConfig,
}));
mock.module('@archon/core/db/codebases', () => ({
  findCodebaseByDefaultCwd: async () => null,
  findCodebaseByPathPrefix: async () => null,
  listCodebaseClaims: async () => [],
  // Credential selection reads a run's codebase through this module.
  getCodebase: async () => null,
}));
const { runDoctor } = await import('../routes/commands');
const nativeEnv = process.env;

const doctorIn = (cwd: string, inheritedEnv: NodeJS.ProcessEnv = { ...process.env }) =>
  runDoctor({ cwd, json: undefined, inheritedEnv } as Parameters<typeof runDoctor>[0]);

test('doctor --cwd runs every directory check on the named directory and fails on a failed diagnostic', async () => {
  // The process reports its directory by real path once doctor has moved there.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'archon-doctor-dispatch-')));
  const savedCwd = process.cwd();
  const project = join(root, 'project');
  const savedEnv = { ...process.env };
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
  const checkCredential = mock(async () => ({
    // Whatever a provider reads from the process directory is the project's.
    cwd: process.cwd(),
    state: 'not_checked' as const,
    source: 'native' as const,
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
      checkCredential,
      listModels: async () => ({ state: 'unsupported' }),
      getType: () => 'fixture',
      getCapabilities: () => descriptor.capabilities,
      async *sendQuery() {
        throw new Error('unused');
      },
    }),
  });
  try {
    Bun.spawnSync(['git', 'init', '-q', project]);
    mkdirSync(join(project, '.archon/workflows'), { recursive: true });
    writeFileSync(
      join(project, '.archon/workflows/probe.yaml'),
      'name: probe\ndescription: Doctor fixture\nnodes:\n  - id: ok\n    bash: "true"\n'
    );
    writeFileSync(join(project, '.env'), 'DOCTOR_FIXTURE_KEY=x\n');
    writeFileSync(join(project, '.archon/.env'), 'ARCHON_PUBLIC_URL=not-a-url\n');
    mkdirSync(join(project, '.claude/skills'), { recursive: true });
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
    const inheritedEnv = {
      ...process.env,
      DOCTOR_FIXTURE_KEY: 'exported',
      ARCHON_HOME: relative(savedCwd, root),
    };
    // Loaded at startup from the shell directory's `.archon/.env`.
    process.env.SHELL_PROJECT_KEY = 'x';
    expect(await doctorIn(project, inheritedEnv)).toBe(1);
    expect(diagnose).toHaveBeenCalledTimes(1);
    expect(await checkCredential.mock.results[0]?.value).toMatchObject({ cwd: project });
    const printed = output.mock.calls.flat().join('\n');
    expect(printed).toContain(
      '✗ fixture: Distinctive probe: fixture needs repair Remedy: repair fixture'
    );
    expect(printed).toContain('✓ Workflow files: 1 workflow(s) load');
    expect(printed).toMatch(
      /✓ Folder project: a run here will use .*project \(not registered yet\)/
    );
    expect(printed).toContain(`1 key from ${join(project, '.env')} is kept out of runs`);
    expect(printed).toContain(`archon-cli is missing from ${join(project, '.claude/skills')}`);
    expect(new Set(loadConfig.mock.calls.map(([cwd]) => cwd))).toEqual(new Set([project]));
    expect(inspectConfig.mock.calls).toEqual([[project]]);
    expect(printed).toContain('✗ Public URL: ');
    // A relative home stays the one the shell named.
    expect(process.env.ARCHON_HOME).toBe(root);
    expect(process.env.SHELL_PROJECT_KEY).toBeUndefined();
    expect(process.env.DOCTOR_FIXTURE_KEY).toBeUndefined();
    expect(printed).toContain('3 check(s) failed');
  } finally {
    clearRegistry();
    output.mockRestore();
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    process.chdir(savedCwd);
    await removeTempTree(root);
  }
});

test('doctor --cwd refuses a directory that does not exist before any check', async () => {
  const missing = join(tmpdir(), 'archon-doctor-missing', 'nowhere');
  const output = spyOn(console, 'log').mockImplementation(() => {});
  const errors = spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(await doctorIn(missing)).toBe(1);
    expect(errors.mock.calls).toEqual([[`Error: Not an existing directory: ${missing}`]]);
    expect(output).not.toHaveBeenCalled();
  } finally {
    output.mockRestore();
    errors.mockRestore();
  }
});

test('dispatch fixtures preserve the native environment object for Windows PATH lookups', () => {
  expect(process.env === nativeEnv).toBe(true);
});
