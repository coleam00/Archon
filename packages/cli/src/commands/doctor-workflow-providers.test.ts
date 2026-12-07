import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, clearConfigCache } from '@archon/core';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import { removeTempTree } from '@archon/paths/test-utils';
import { clearRegistry, providerRegistry, registerProvider } from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { descriptor } from '@archon/providers/claude/descriptor';
import { UserAiPrefsError, type UserAiPrefsLayer } from '@archon/workflows/base-ai-profile';
import type { CheckResult } from './doctor-check';
import { checkInstalledProviders } from './doctor-providers';

const hostCheck = async (): Promise<CheckResult> => ({
  label: 'Host check',
  status: 'skip',
  message: 'isolated from workflow-provider acceptance tests',
});
mock.module('./doctor-database', () => ({ checkDatabase: hostCheck }));
mock.module('./doctor-folder-project', () => ({ checkFolderProject: hostCheck }));
const connectedProviders = await import('./doctor-connected-providers');
mock.module('./doctor-connected-providers', () => ({
  ...connectedProviders,
  checkConnectedProviders: hostCheck,
}));
mock.module('./doctor-install', () => ({
  checkWorkspaceWritable: hostCheck,
  checkBundledDefaults: hostCheck,
  checkTelemetry: hostCheck,
}));
mock.module('./doctor-skill', () => ({ checkArchonSkill: hostCheck }));
mock.module('./doctor-platforms', () => ({
  checkGitHubApp: hostCheck,
  checkSlack: hostCheck,
}));
const providerChecks = await import('./doctor-providers');
mock.module('./doctor-providers', () => ({
  ...providerChecks,
  checkProviderDiagnostics: async () => [],
}));
let readPrefs: () => Promise<UserAiPrefsLayer | UserAiPrefsError>;
mock.module('../utils/install-user-ai-prefs', () => ({
  readInstallUserAiPrefs: () => readPrefs(),
}));
const { checkWorkflows } = await import('./doctor-workflow-providers');
const { doctorCommand } = await import('./doctor');

const savedEnv = { ...process.env };
const savedCwd = process.cwd();
let root: string;
let project: string;
let output: ReturnType<typeof spyOn<Console, 'log'>>;
const configText = 'defaults:\n  loadDefaultWorkflows: false\n  loadDefaultCommands: false\n';

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'archon-doctor-workflows-'));
  project = join(root, 'project');
  await mkdir(join(project, '.archon/workflows'), { recursive: true });
  process.env.ARCHON_HOME = join(root, 'home');
  process.env.DEFAULT_AI_ASSISTANT = '';
  process.env.LOG_LEVEL = 'silent';
  process.chdir(project);
  readPrefs = async () => ({});
  setPlatformPolicies([]);
  clearRegistry();
  clearConfigCache();
  registerBuiltinProviders();
  await writeFile(join(project, '.archon/config.yaml'), configText);
  output = spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(async () => {
  output.mockRestore();
  clearRegistry();
  clearConfigCache();
  process.chdir(savedCwd);
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  await removeTempTree(root);
});

async function workflow(body: string, prefix = '', global = false) {
  const folder = global ? join(root, 'home/workflows') : join(project, '.archon/workflows');
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, 'probe.yaml'),
    `name: probe\ndescription: Doctor fixture\n${prefix}nodes:\n${body}`
  );
}

async function focusedDoctor() {
  const checks = await checkWorkflows();
  output.mockClear();
  const exit = await doctorCommand();
  return { ...checks, exit, printed: output.mock.calls.flat().join('\n') };
}

test('missing default fails with the remedy; explicit provider scopes remain supported', async () => {
  expect((await loadConfig(project)).assistant).toBeUndefined();
  for (const body of [
    '  - id: ai\n    prompt: hello\n',
    '  - id: group\n    loop_group:\n      max_iterations: 1\n      until: done\n      nodes:\n        - id: ai\n          prompt: hello\n',
    '  - id: gate\n    approval:\n      message: Review\n      on_reject:\n        prompt: revise\n        max_attempts: 1\n',
  ]) {
    await workflow(body);
    const result = await focusedDoctor();
    expect(result.providers.status).toBe('fail');
    expect(result.exit).toBe(1);
    expect(result.providers.message).toContain('probe');
    expect(output.mock.calls.flat().join('\n')).toContain('archon ai default <provider>');
    expect(output.mock.calls.flat().join('\n')).toContain('archon setup');
    expect(output.mock.calls.flat().join('\n')).toContain('✗ Workflow providers: probe');
  }
  await rm(join(project, '.archon/workflows/probe.yaml'));
  await workflow('  - id: ai\n    prompt: hello\n', '', true);
  expect((await focusedDoctor()).exit).toBe(1);
  await rm(join(root, 'home/workflows/probe.yaml'));
  for (const [body, prefix, extraConfig] of [
    ['  - id: ai\n    provider: codex\n    prompt: hello\n', '', ''],
    ['  - id: ai\n    prompt: hello\n', 'provider: codex\n', ''],
    [
      '  - id: ai\n    model: large\n    prompt: hello\n',
      '',
      'tiers:\n  large:\n    provider: codex\n    model: gpt-5.5\n',
    ],
  ]) {
    await writeFile(join(project, '.archon/config.yaml'), configText + extraConfig);
    await workflow(body, prefix);
    const result = await focusedDoctor();
    expect(result.providers.status).toBe('pass');
    expect(result.allowEmptyProviderInventory).toBe(false);
    expect(result.exit).toBe(0);
  }
});

test('script and bash workflows, or no workflows, pass with no providers; broken inventory still fails', async () => {
  clearRegistry();
  for (const body of [
    '  - id: shell\n    bash: "true"\n  - id: code\n    script: console.log(1)\n    runtime: bun\n',
    undefined,
  ]) {
    if (body) await workflow(body);
    else await rm(join(project, '.archon/workflows/probe.yaml'));
    const result = await focusedDoctor();
    expect(result.providers.status).toBe('pass');
    expect(result.exit).toBe(0);
    expect(result.allowEmptyProviderInventory).toBe(true);
    expect(output.mock.calls.flat().join('\n')).toContain(
      '○ Installed providers: Discovered workflows need no provider'
    );
    const broken = await checkInstalledProviders(
      providerRegistry,
      async () => ({
        versions: new Map(),
        notices: ['broken provider receipt'],
      }),
      result.allowEmptyProviderInventory
    );
    expect(broken.status).toBe('fail');
    const unavailable = await checkInstalledProviders(
      {
        ...providerRegistry,
        unavailable: id => (id === 'codex' ? 'codex plugin unavailable' : undefined),
      },
      async () => ({ versions: new Map(), notices: [] }),
      result.allowEmptyProviderInventory
    );
    expect(unavailable.status).toBe('fail');
  }
});

test('a workflow file that does not load fails Workflow files with or without a default provider', async () => {
  const expectBrokenFile = (result: Awaited<ReturnType<typeof focusedDoctor>>) => {
    expect(result.files.status).toBe('fail');
    expect(result.exit).toBe(1);
    expect(result.allowEmptyProviderInventory).toBe(false);
    expect(result.printed).toContain('✗ Workflow files: probe.yaml');
  };
  clearRegistry();
  await workflow('  - id: invalid\n');
  const withoutDefault = await focusedDoctor();
  expectBrokenFile(withoutDefault);
  expect(withoutDefault.providers.status).toBe('skip');

  registerProvider({
    id: 'fixture',
    displayName: 'Fixture',
    builtIn: false,
    capabilities: descriptor.capabilities,
    credentials: { kind: 'static', specs: [], vendorFor: () => undefined },
    parseConfig: raw => raw,
    factory: () => ({
      checkCredential: async () => ({ state: 'not_checked', source: 'native' }),
      getType: () => 'fixture',
      getCapabilities: () => descriptor.capabilities,
      async *sendQuery() {
        throw new Error('unused');
      },
    }),
  });
  for (const extra of ['defaultAssistant: fixture\n', '']) {
    await writeFile(join(project, '.archon/config.yaml'), configText + extra);
    expect((await loadConfig(project)).assistant).toBe('fixture');
    await workflow('  - id: shell\n    bash: "true"\n');
    const loads = await focusedDoctor();
    expect(loads.files.status).toBe('pass');
    expect(loads.providers.status).toBe('skip');
    expect(loads.exit).toBe(0);
    expect(loads.printed).toContain('fixture: not checked');
    await workflow('  - id: invalid\n');
    const withDefault = await focusedDoctor();
    expectBrokenFile(withDefault);
    expect(withDefault.providers.status).toBe('skip');
  }
});

const aliased = "  - id: ai\n    model: '@reviewer'\n    prompt: hello\n";

test('a workflow resolves through the user-scope aliases and default provider', async () => {
  await workflow(aliased);
  expect((await focusedDoctor()).printed).toContain("Unknown alias '@reviewer'");
  readPrefs = async () => ({ aliases: { '@reviewer': { provider: 'codex', model: 'gpt-5.5' } } });
  expect((await focusedDoctor()).providers.status).toBe('pass');

  await workflow('  - id: ai\n    model: large\n    prompt: hello\n');
  expect((await focusedDoctor()).providers.status).toBe('fail');
  readPrefs = async () => ({ defaultProvider: 'codex' });
  expect((await focusedDoctor()).providers.status).toBe('pass');
});

test('preferences that cannot be used fail the row and the other rows still print', async () => {
  await workflow('  - id: shell\n    bash: "true"\n');
  for (const [read, message] of [
    [
      async () => new UserAiPrefsError('aliases', new Error('stored detail')),
      'archon ai alias set',
    ],
    [() => Promise.reject(new Error('stored detail')), 'could not be read'],
  ] as const) {
    readPrefs = read;
    const { exit, printed } = await focusedDoctor();
    expect(exit).toBe(1);
    expect(printed).toContain('✗ Workflow providers: Your stored AI preferences');
    expect(printed).toContain(message);
    expect(printed).toContain('✓ Workflow files');
    expect(printed).toContain('Host check');
    expect(printed).not.toContain('stored detail');
  }
});

test('with a default provider, unusable preferences are still reported', async () => {
  await writeFile(join(project, '.archon/config.yaml'), `${configText}assistant: claude\n`);
  const literal = '  - id: ai\n    model: sonnet\n    prompt: hello\n';
  await workflow(literal);
  expect((await checkWorkflows()).providers.status).toBe('skip');

  readPrefs = async () => new UserAiPrefsError('tiers', new Error('not valid'));
  expect((await checkWorkflows()).providers.status).toBe('fail');

  // One whose provider is not installed fails only when a workflow needs it.
  readPrefs = async () => ({
    aliases: { '@reviewer': { provider: 'secret-provider', model: 'm' } },
    unusable: {
      '@reviewer': new UserAiPrefsError({ uninstalled: '@reviewer' }, new Error('not installed')),
    },
  });
  for (const [body, status] of [
    [literal, 'warn'],
    [aliased, 'fail'],
  ] as const) {
    await workflow(body);
    const { providers } = await checkWorkflows();
    expect(providers.status).toBe(status);
    expect(providers.message).toContain('archon ai alias set @reviewer');
    expect(providers.message).not.toContain('secret-provider');
  }
});
