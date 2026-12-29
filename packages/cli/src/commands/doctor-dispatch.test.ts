import { expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archonCliInvocation } from '@archon/paths/cli-command';
import { removeTempTree } from '@archon/paths/test-utils';
import { clearRegistry, registerProvider } from '@archon/providers';
import { descriptor } from '@archon/providers/claude/descriptor';
import type { DoctorReport } from './doctor';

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
const { runDoctor } = await import('../routes/commands');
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

test('archon doctor --cwd reports what doctor run inside the directory reports', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'archon-doctor-cwd-')));
  const [shell, home, project] = [
    join(root, 'work/shell'),
    join(root, 'work/home'),
    join(root, 'project'),
  ];
  const doctor = (cwd: string, archonHome: string, ...args: string[]) => {
    const { exitCode, stdout } = Bun.spawnSync([...archonCliInvocation(), 'doctor', ...args], {
      cwd,
      env: {
        PATH: process.env.PATH,
        SYSTEMROOT: process.env.SYSTEMROOT,
        HOME: root,
        USERPROFILE: root,
        ARCHON_HOME: archonHome,
        ARCHON_TELEMETRY_DISABLED: '1',
        // The project's `.env` names it, so doctor must use SQLite instead of this address.
        DATABASE_URL: 'postgres://127.0.0.1:1/exported',
      },
    });
    return { exitCode, report: stdout.toString() };
  };
  try {
    mkdirSync(join(shell, '.archon'), { recursive: true });
    // Startup loads it before doctor starts again in the project, which must not inherit it.
    writeFileSync(join(shell, '.archon/.env'), 'ARCHON_PUBLIC_URL=not-a-url\n');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'config.yaml'), 'forge: not-a-map\n');
    mkdirSync(join(project, '.archon/workflows'), { recursive: true });
    writeFileSync(join(project, '.env'), 'DATABASE_URL=postgres://127.0.0.1:1/project\n');
    writeFileSync(
      join(project, '.archon/config.yaml'),
      'defaults:\n  loadDefaultWorkflows: false\n'
    );
    writeFileSync(
      join(project, '.archon/workflows/probe.yaml'),
      'name: probe\ndescription: Doctor fixture\nnodes:\n  - id: ok\n    bash: "true"\n'
    );
    const inside = doctor(project, home);
    expect(inside.exitCode).toBe(1);
    expect(inside.report).toContain(`1 key from ${join(project, '.env')} is kept out of runs`);
    expect(inside.report).toContain('✓ Database: reachable (sqlite)');
    expect(inside.report).toContain('✓ Workflow files: 1 workflow(s) load');
    expect(inside.report).toContain('✗ Forge config: ');
    const document = doctor(shell, '../home', '--cwd', project, '--json');
    expect(document.exitCode).toBe(inside.exitCode);
    const { ok, directory, checks } = JSON.parse(document.report) as DoctorReport;
    expect({ ok, directory }).toEqual({ ok: false, directory: project });
    for (const { label, message } of checks)
      expect(inside.report).toContain(`${label}: ${message}`);
    expect(checks).toContainEqual({
      check: 'archon-skill',
      label: 'Archon skill',
      status: 'skip',
      message: 'not installed (run `archon skill add .` if you use Claude Code or Codex skills)',
      fixes: ['archon skill add .'],
    });
    // A relative home stays the one the shell named.
    expect(doctor(shell, '../home', '--cwd', project)).toEqual({
      exitCode: inside.exitCode,
      report: `Checking ${project}. Run any command suggested below from there.\n\n${inside.report}`,
    });
  } finally {
    await removeTempTree(root);
  }
}, 60_000);

test('doctor --cwd refuses a directory that does not exist before any check', async () => {
  const missing = join(tmpdir(), 'archon-doctor-missing', 'nowhere');
  const output = spyOn(console, 'log').mockImplementation(() => {});
  const errors = spyOn(console, 'error').mockImplementation(() => {});
  try {
    const ctx = { cwd: missing, values: {}, inheritedEnv: {} } as Parameters<typeof runDoctor>[0];
    expect(await runDoctor(ctx)).toBe(1);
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
