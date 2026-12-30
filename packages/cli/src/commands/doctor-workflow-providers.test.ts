import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { getLogLevel, setLogLevel } from '@archon/paths';
import { chmod, mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadConfig, clearConfigCache } from '@archon/core';
import { closeDatabase } from '@archon/core/db/connection';
import { setUserAliases } from '@archon/core/db/user-ai-prefs-store';
import { removeCredential, saveCredential, setDefault } from '@archon/core/db/named-credentials';
import { findOrCreateUserByPlatformIdentity } from '@archon/core/db/users';
import { createWorkflowDeps } from '@archon/core/workflows/store-adapter';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import { packTreePath, receiptPath } from '@archon/plugin-manifest/store';
import { removeTempTree } from '@archon/paths/test-utils';
import { clearRegistry, providerRegistry, registerProvider } from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { descriptor } from '@archon/providers/claude/descriptor';
import { UserAiPrefsError, type UserAiPrefsLayer } from '@archon/workflows/base-ai-profile';
import { assertRunCredentials, prepareRunAiConfiguration } from '@archon/workflows/run-preflight';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import { captureStreams } from '../test-support/command';
import type { DoctorReport } from './doctor';
import type { CheckResult } from './doctor-check';
import { checkInstalledProviders } from './doctor-providers';

const hostCheck = async (): Promise<CheckResult> => ({
  label: 'Host check',
  status: 'skip',
  message: 'isolated from workflow-provider acceptance tests',
});
mock.module('./doctor-database', () => ({ checkDatabase: hostCheck }));
mock.module('./doctor-holds', () => ({ checkHolds: hostCheck }));
mock.module('./doctor-folder-project', () => ({ checkFolderProject: hostCheck }));
const connectedProviders = await import('./doctor-connected-providers');
mock.module('./doctor-connected-providers', () => ({
  ...connectedProviders,
  checkConnectedProviders: hostCheck,
}));
mock.module('./doctor-install', () => ({
  checkInstallKind: hostCheck,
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
const { checkProviderDiagnostics } = providerChecks;
// Only the Pi-like fixture runs real diagnostics; the built-in providers would probe this host.
const diagnosed: string[] = [];
const diagnosedWith = new Map<string, Parameters<typeof checkProviderDiagnostics>[1]>();
mock.module('./doctor-providers', () => ({
  ...providerChecks,
  checkProviderDiagnostics: async (
    id: string,
    options?: Parameters<typeof checkProviderDiagnostics>[1]
  ) => {
    diagnosed.push(id);
    diagnosedWith.set(id, options);
    return id === 'fixture-pi' || id === 'pi' ? checkProviderDiagnostics(id, options) : [];
  },
}));
const { readInstallUserAiPrefs } = await import('../utils/install-user-ai-prefs');
let readPrefs: () => Promise<UserAiPrefsLayer | UserAiPrefsError>;
mock.module('../utils/install-user-ai-prefs', () => ({
  readInstallUserAiPrefs: () => readPrefs(),
}));
const workflowChecks = await import('./doctor-workflow-providers');
const { checkWorkflows, diagnosisFor } = workflowChecks;
const { doctorCommand } = await import('./doctor');
const { diagnoseWithSelectedModels } = await import('./setup-ai');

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
  diagnosed.length = 0;
  diagnosedWith.clear();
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

/** An install default whose login check runs nothing on this machine. */
function registerFixtureProvider() {
  registerProvider({
    id: 'fixture',
    displayName: 'Fixture',
    builtIn: false,
    capabilities: descriptor.capabilities,
    credentials: { kind: 'static', specs: [], vendorFor: () => undefined },
    parseConfig: raw => raw,
    factory: () => ({
      checkCredential: async () => ({ state: 'not_checked', source: 'native' }),
      listModels: async () => ({ state: 'unsupported' }),
      getType: () => 'fixture',
      getCapabilities: () => descriptor.capabilities,
      async *sendQuery() {
        throw new Error('unused');
      },
    }),
  });
}

/**
 * A provider whose diagnostics need a model, like Pi: they fail with a remedy without one, and
 * report `not_connected` as a failure for a model whose backend has no credential (here, one
 * starting `nocred`), as Pi's own diagnose does (proved in Pi's provider tests). Its login
 * check answers the same way, so the Assistant login row shows which model it was given.
 * A `google/` model has no native login, so Google is usable only through a stored key. With
 * `nativeDefault`, it resolves a node's missing model to that one, as Pi resolves its own CLI
 * default, and consumes a stored Google key.
 */
function registerPiLikeProvider(nativeDefault?: string, id = 'fixture-pi') {
  registerProvider({
    id,
    displayName: 'Fixture Pi',
    builtIn: false,
    capabilities: descriptor.capabilities,
    credentials: {
      kind: 'static',
      specs: nativeDefault ? [{ vendor: 'google', displayName: 'Google', kinds: ['api_key'] }] : [],
      vendorFor: model => (model?.startsWith('google/') ? 'google' : undefined),
    },
    parseConfig: raw => raw,
    factory: () => ({
      ...(nativeDefault ? { resolveCredentialModel: async () => nativeDefault } : {}),
      checkCredential: async request => {
        const model = request.model ?? request.assistantConfig?.model;
        return typeof model !== 'string'
          ? { state: 'check_failed', source: 'native', evidence: 'requires a model' }
          : model.startsWith('nocred') || model.startsWith('google/')
            ? { state: 'not_connected', source: 'native' }
            : { state: 'usable', source: 'native' };
      },
      listModels: async () => ({ state: 'unsupported' }),
      getType: () => id,
      getCapabilities: () => descriptor.capabilities,
      diagnose: async request => {
        const model = request.model ?? request.assistantConfig?.model;
        const result =
          typeof model !== 'string'
            ? ({
                status: 'fail',
                message: 'requires a model',
                remedy: 'set assistants.fixture-pi.model',
              } as const)
            : model.startsWith('nocred') || model.startsWith('google/')
              ? ({
                  status: 'fail',
                  message: 'Backend credential status: not_connected',
                  remedy: 'connect the backend credential',
                } as const)
              : ({ status: 'ok', message: `usable for ${model}` } as const);
        return {
          checks: [
            {
              id: id === 'pi' ? 'pi-credentials' : 'backend-credentials',
              label: 'backend credentials',
              ...result,
            },
          ],
        };
      },
      async *sendQuery() {
        throw new Error('unused');
      },
    }),
  });
}

async function focusedDoctor() {
  const checks = await checkWorkflows();
  output.mockClear();
  const exit = await doctorCommand();
  return { ...checks, exit, printed: output.mock.calls.flat().join('\n') };
}

test('when workflow discovery throws, --json reports every check and the text run stops with the error', async () => {
  const discovery = spyOn(workflowChecks, 'checkWorkflows').mockRejectedValue(new Error('blew up'));
  const level = getLogLevel();
  setLogLevel('silent');
  try {
    const { value: exit, stdout } = await captureStreams(() => doctorCommand({ json: true }));
    expect(exit).toBe(1);
    const { checks } = JSON.parse(stdout) as DoctorReport;
    const threw = checks.filter(({ message }) => message === 'check threw: blew up');
    expect(threw.map(({ check }) => check)).toEqual(
      expect.arrayContaining(['workflow-files', 'workflow-providers', 'assistant-login'])
    );
    expect(threw.every(({ status }) => status === 'fail')).toBe(true);
    expect(checks).toContainEqual(expect.objectContaining({ check: 'database', status: 'skip' }));
    await expect(doctorCommand()).rejects.toThrow('blew up');
  } finally {
    setLogLevel(level);
    discovery.mockRestore();
  }
});

test('missing default fails with the remedy; explicit provider scopes remain supported', async () => {
  expect((await loadConfig(project)).assistant).toBeUndefined();
  for (const body of [
    '  - id: ai\n    prompt: hello\n',
    '  - id: group\n    loop_group:\n      max_iterations: 1\n      until_bash: "true"\n      nodes:\n        - id: ai\n          prompt: hello\n',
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

test('Script runtimes warns once per runtime a run would not find, counting workflows', async () => {
  clearRegistry();
  const folder = join(project, '.archon/workflows');
  const write = (name: string, nodes: string) =>
    writeFile(
      join(folder, `${name}.yaml`),
      `name: ${name}\ndescription: Doctor fixture\nnodes:\n${nodes}`
    );
  const bunNode = (id: string, indent = '  ') =>
    `${indent}- id: ${id}\n${indent}  script: console.log(1)\n${indent}  runtime: bun\n`;
  await write('two-bun', bunNode('a') + bunNode('b'));
  await write('shell', '  - id: sh\n    bash: "true"\n');
  // An installed plugin pack, written where `archon plugin add` leaves one: its entrypoint
  // runs bun only inside a loop group, and uv.
  const plugins = join(root, 'home/plugins');
  const manifest = {
    schemaVersion: 1,
    kind: 'workflow-pack',
    name: 'kit',
    description: 'Doctor fixture pack',
    entrypoints: { grouped: 'grouped/grouped.yaml' },
  };
  const commit = 'a'.repeat(40);
  const tree = packTreePath(plugins, 'acme/kit', commit);
  await mkdir(join(tree, 'grouped'), { recursive: true });
  await writeFile(join(tree, 'archon-plugin.json'), JSON.stringify(manifest));
  await writeFile(
    join(tree, 'grouped/grouped.yaml'),
    `name: grouped\ndescription: Doctor fixture\nnodes:\n  - id: group\n    loop_group:\n      max_iterations: 1\n      until_bash: "true"\n      nodes:\n${bunNode('inner', '        ')}` +
      '  - id: py\n    script: print(1)\n    runtime: uv\n'
  );
  const receipt = receiptPath(plugins, 'acme/kit');
  await mkdir(dirname(receipt), { recursive: true });
  await writeFile(
    receipt,
    JSON.stringify({
      schemaVersion: 1,
      id: 'acme/kit',
      manifest,
      commit,
      installedAt: new Date(0).toISOString(),
    })
  );
  const bin = join(root, 'bin');
  await mkdir(bin);
  // Windows finds a command by its extension, POSIX by its mode bit.
  const stub = async (runtime: string) => {
    const file = join(bin, process.platform === 'win32' ? `${runtime}.exe` : runtime);
    await writeFile(file, '#!/bin/sh\nexit 0\n');
    await chmod(file, 0o755);
  };
  const withPath = async (path: string) => {
    await writeFile(
      join(project, '.archon/config.yaml'),
      `${configText}env:\n  PATH: ${JSON.stringify(path)}\n`
    );
    clearConfigCache();
    return focusedDoctor();
  };
  const notFound = (runtime: string, count: number) =>
    `! Script runtimes: \`${runtime}\` was not found on the PATH a run from this directory gets on this host; ${count} workflow(s) have \`${runtime}\` script nodes and need it. Install ${runtime}: `;

  const empty = await withPath(bin);
  expect(empty.files.message).toBe('3 workflow(s) load');
  expect(empty.printed).toContain(notFound('bun', 2));
  expect(empty.printed).toContain(`${notFound('uv', 1)}https://docs.astral.sh`);
  expect(empty.printed).not.toMatch(/container|image/i);
  // A warning only: the run of a workflow that needs neither is not at risk.
  expect(empty.exit).toBe(0);

  await stub('uv');
  const withUv = await withPath(bin);
  expect(withUv.printed).toContain(`${notFound('bun', 2)}https://bun.sh`);
  expect(withUv.printed).not.toContain('`uv`');

  await stub('bun');
  expect((await withPath(bin)).printed).toContain(
    '✓ Script runtimes: bun, uv found on the PATH a run from this directory gets on this host'
  );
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

  registerFixtureProvider();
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

test("the CLI user's stored alias is read from the database", async () => {
  process.env.DATABASE_URL = '';
  process.env.ARCHON_USER_ID = 'doctor-user';
  await workflow(aliased);
  await closeDatabase();
  try {
    const user = await findOrCreateUserByPlatformIdentity('cli', 'doctor-user', 'doctor-user');
    await setUserAliases(user.id, { '@reviewer': { provider: 'codex', model: 'gpt-5.5' } });
    readPrefs = readInstallUserAiPrefs;
    expect((await checkWorkflows()).providers.status).toBe('pass');
  } finally {
    await closeDatabase();
  }
});

test('preferences that cannot be used fail the row and the other rows still print', async () => {
  await workflow('  - id: shell\n    bash: "true"\n');
  for (const [read, repair] of [
    [
      async () => new UserAiPrefsError('aliases', new Error('stored detail')),
      'archon ai alias set',
    ],
    [async () => new UserAiPrefsError('unreadable', new Error('stored detail')), 'Database'],
    [() => Promise.reject(new Error('stored detail')), 'Database'],
  ] as const) {
    readPrefs = read;
    const { exit, files, providers, printed } = await focusedDoctor();
    expect(exit).toBe(1);
    expect(files.status).toBe('pass');
    expect(providers.status).toBe('fail');
    expect(providers.message).toContain(repair);
    expect(providers.message).not.toContain('archon doctor');
    expect(printed).toContain(providers.message);
    expect(printed).toContain('Workflow files');
    expect(printed).toContain('Host check');
    expect(printed).not.toContain('stored detail');
  }
});

const node = (model: string) => `  - id: ask\n    model: '${model}'\n    prompt: hello\n`;
const retiredAlias = {
  aliases: { '@reviewer': { provider: 'secret-provider', model: 'm' } },
  unusable: {
    '@reviewer': new UserAiPrefsError({ uninstalled: '@reviewer' }, new Error('not installed')),
  },
};
const brokenDefault = {
  unusableDefault: new UserAiPrefsError('default provider or model', new Error('not installed')),
};

test.each([
  ['nothing is wrong with them', node('@not-the-users'), {}, 'skip', ''],
  ['no workflow needs the alias', node('m'), retiredAlias, 'warn', 'archon ai alias set @reviewer'],
  ['a workflow needs the alias', node('@reviewer'), retiredAlias, 'fail', 'archon ai alias set'],
  ['no workflow needs the default', node('m'), brokenDefault, 'warn', 'archon ai default'],
  ['a workflow needs the default', node('large'), brokenDefault, 'fail', 'archon ai default'],
] as const)(
  'with an install default, the preferences decide the row when %s',
  async (_case, body, prefs, status, repair) => {
    clearRegistry();
    registerFixtureProvider();
    await workflow(body);
    readPrefs = async () => prefs;
    const { providers, exit } = await focusedDoctor();
    expect(providers.status).toBe(status);
    expect(exit).toBe(status === 'fail' ? 1 : 0);
    expect(providers.message).toContain(repair);
    expect(providers.message).not.toContain('secret-provider');
    if (status === 'fail') {
      expect(providers.message).toContain('probe');
      expect(providers.message).toContain("'ask'");
    }
  }
);

/** The install default lives in the home config; a repo config cannot set it. */
async function homeConfig(defaultProvider: string, extra = '') {
  await mkdir(join(root, 'home'), { recursive: true });
  await writeFile(join(root, 'home/config.yaml'), `defaultAssistant: ${defaultProvider}\n${extra}`);
}

test.each([
  ['a repo tier', 'tiers:\n  large:\n    provider: fixture-pi\n    model: x\n', undefined, {}],
  ['a repo alias', "aliases:\n  '@pi':\n    provider: fixture-pi\n    model: x\n", undefined, {}],
  [
    'a stored user alias',
    '',
    undefined,
    { aliases: { '@pi': { provider: 'fixture-pi', model: 'x' } } },
  ],
  [
    'a workflow node with a model',
    '',
    '  - id: ai\n    provider: fixture-pi\n    model: x\n    prompt: hello\n',
    {},
  ],
] as const)(
  'a provider selected by %s is diagnosed with its model',
  async (_case, repoConfig, body, prefs) => {
    registerFixtureProvider();
    registerPiLikeProvider();
    await homeConfig('fixture');
    await writeFile(join(project, '.archon/config.yaml'), configText + repoConfig);
    await workflow(body ?? '  - id: shell\n    bash: "true"\n');
    readPrefs = async () => prefs;
    const { exit, printed } = await focusedDoctor();
    expect(diagnosed).not.toContain('codex');
    expect(printed).toContain('✓ fixture-pi (x): backend credentials: usable for x');
    expect(exit).toBe(0);
  }
);

test('a provider is diagnosed once per selected model, so a second backend without a credential fails', async () => {
  registerFixtureProvider();
  registerPiLikeProvider();
  await homeConfig('fixture', 'assistants:\n  fixture-pi:\n    model: x\n');
  await writeFile(
    join(project, '.archon/config.yaml'),
    `${configText}tiers:\n  large:\n    provider: fixture-pi\n    model: nocred-y\n`
  );
  await workflow('  - id: shell\n    bash: "true"\n');
  const { exit, printed } = await focusedDoctor();
  expect(printed).toContain('✓ fixture-pi (x): backend credentials: usable for x');
  expect(printed).toContain(
    '✗ fixture-pi (nocred-y): backend credentials: Backend credential status: not_connected'
  );
  expect(exit).toBe(1);
});

test.each([
  ['the default provider', 'fixture-pi', undefined, {}, true],
  [
    'a workflow node without a model',
    'fixture',
    '  - id: ai\n    provider: fixture-pi\n    prompt: hello\n',
    {},
    true,
  ],
  [
    'the install default under a user-scope default',
    'fixture-pi',
    undefined,
    { defaultProvider: 'fixture' },
    true,
  ],
  ['nothing, but a workflow file did not load', 'fixture', '  - id: invalid\n', {}, false],
] as const)(
  'a provider selected by %s with no model anywhere is diagnosed and its failure fails doctor',
  async (_case, defaultProvider, body, prefs, known) => {
    registerFixtureProvider();
    registerPiLikeProvider();
    await homeConfig(defaultProvider);
    await workflow(body ?? '  - id: shell\n    bash: "true"\n');
    readPrefs = async () => prefs;
    const { exit, printed } = await focusedDoctor();
    expect(diagnosed).toContain('fixture-pi');
    // Unknown selection diagnoses every provider, codex included.
    expect(diagnosed.includes('codex')).toBe(!known);
    // Under unknown selection the row names what kept the model from resolving.
    const subject = known
      ? 'fixture-pi'
      : 'fixture-pi (model not resolved: workflow files did not load (probe.yaml))';
    expect(printed).toContain(
      `✗ ${subject}: backend credentials: requires a model Remedy: set assistants.fixture-pi.model`
    );
    expect(exit).toBe(1);
  }
);

const tierOnlyPi = `${configText}tiers:\n  large:\n    provider: fixture-pi\n    model: x\n`;

async function brokenWorkflowFile() {
  await writeFile(
    join(project, '.archon/workflows/broken.yaml'),
    'name: broken\ndescription: Doctor fixture\nnodes:\n  - id: invalid\n'
  );
}

test('a broken workflow file does not hide the model a tier binds', async () => {
  registerFixtureProvider();
  registerPiLikeProvider();
  await homeConfig('fixture');
  await writeFile(
    join(project, '.archon/config.yaml'),
    `${tierOnlyPi}  medium:\n    provider: codex\n    model: gpt-5.5\n`
  );
  await workflow('  - id: shell\n    bash: "true"\n');
  await brokenWorkflowFile();
  const { exit, files, selection, printed } = await focusedDoctor();
  expect(files.status).toBe('fail');
  expect(printed).toContain('✗ Workflow files: broken.yaml');
  expect([...(selection.models.get('fixture-pi') ?? [])]).toEqual(['x']);
  expect(selection.unresolved).toEqual(['workflow files did not load (broken.yaml)']);
  // Every provider is still diagnosed, and Pi against the tier's model. Only a provider
  // whose credential depends on its model has its rows labelled with what did not load.
  expect(diagnosed).toContain('codex');
  // Codex keeps what it got before: under incomplete selection, no models and no label,
  // although a tier names one.
  expect([...(selection.models.get('codex') ?? [])]).toEqual(['gpt-5.5']);
  expect(diagnosisFor(selection, 'codex')).toEqual({ unresolved: [] });
  expect(diagnosedWith.get('codex')).toEqual({ unresolved: [] });
  expect(diagnosisFor(selection, 'fixture-pi')).toEqual({
    models: new Set(['x']),
    unresolved: selection.unresolved,
  });
  expect(printed).toContain('✓ fixture-pi (x): backend credentials: usable for x');
  expect(printed).not.toContain('requires a model');
  expect(exit).toBe(1);
  expect(await diagnoseWithSelectedModels(project)('fixture-pi')).toEqual([
    { label: 'fixture-pi (x): backend credentials', status: 'pass', message: 'usable for x' },
  ]);
});

test('stored AI settings that cannot be used are named on a provider whose model did not resolve', async () => {
  registerFixtureProvider();
  registerPiLikeProvider();
  await homeConfig('fixture');
  await workflow('  - id: shell\n    bash: "true"\n');
  readPrefs = async () => new UserAiPrefsError('unreadable', new Error('stored detail'));
  const { providers, selection, printed } = await focusedDoctor();
  expect(providers.status).toBe('fail');
  expect(printed).toContain(`✗ Workflow providers: ${providers.message}`);
  // The reason carries the problem itself, since setup prints no Workflow providers row.
  expect(selection.unresolved).toHaveLength(1);
  expect(selection.unresolved[0]).toStartWith('stored AI settings cannot be used: ');
  expect(selection.unresolved[0]).toContain('Database');
  expect(diagnosed).toContain('codex');
  expect(printed).toContain(
    `✗ fixture-pi (model not resolved: ${selection.unresolved[0]}): backend credentials: requires a model`
  );
  const [setupRow] = await diagnoseWithSelectedModels(project)('fixture-pi');
  expect(setupRow.status).toBe('fail');
  expect(setupRow.label).toContain('stored AI settings cannot be used');
  expect(setupRow.label).toContain('Database');
  expect(setupRow.message).toContain('requires a model');
});

test('a workflow that does not resolve keeps the models of the ones discovered after it', async () => {
  registerPiLikeProvider();
  // Home-scope workflows are discovered before the project's.
  await workflow('  - id: ai\n    prompt: hello\n', '', true);
  await rm(join(project, '.archon/workflows/probe.yaml'), { force: true });
  await writeFile(
    join(project, '.archon/workflows/explicit.yaml'),
    'name: explicit\ndescription: Doctor fixture\nnodes:\n  - id: ai\n    provider: fixture-pi\n    model: x\n    prompt: hello\n'
  );
  const { providers, selection, printed } = await focusedDoctor();
  expect(providers).toEqual({
    label: 'Workflow providers',
    status: 'fail',
    message:
      'probe needs a default provider. Run `archon ai default <provider>` or `archon setup`.',
  });
  expect([...(selection.models.get('fixture-pi') ?? [])]).toEqual(['x']);
  expect(selection.unresolved).toEqual([
    'workflows did not resolve (probe); run `archon validate workflows --all`',
  ]);
  expect(printed).toContain('✓ fixture-pi (x): backend credentials: usable for x');
});

// Which model and credential a run uses for a node with no model is run preflight's decision
// (it pins Pi's own default and accepts a stored key first). Doctor adds no check for it.
test('a Pi node with no model adds no check that run preflight would not make', async () => {
  process.env.DATABASE_URL = '';
  process.env.ARCHON_USER_ID = 'doctor-user';
  registerPiLikeProvider('google/native-default');
  await homeConfig('fixture-pi');
  await writeFile(join(project, '.archon/config.yaml'), tierOnlyPi);
  await workflow('  - id: ai\n    provider: fixture-pi\n    prompt: hello\n');
  await closeDatabase();
  try {
    const user = await findOrCreateUserByPlatformIdentity('cli', 'doctor-user', 'doctor-user');
    await saveCredential({
      vendor: 'google',
      name: 'work',
      kind: 'api_key',
      apiKey: 'not-a-real-key',
    });
    await setDefault({ vendor: 'google', projectKey: null, name: 'work', setBy: 'operator' });
    readPrefs = readInstallUserAiPrefs;
    const { exit, selection, printed } = await focusedDoctor();

    // The run's side, on the same fixture and the production dependencies.
    const deps = createWorkflowDeps();
    const { workflows } = await discoverWorkflowsWithConfig(project, () => loadConfig(project));
    const probe = workflows.find(({ workflow }) => workflow.name === 'probe');
    if (!probe) throw new Error('probe did not load');
    const prepared = await prepareRunAiConfiguration(deps, probe.workflow, project, {
      userId: user.id,
    });
    const runModels = prepared.requirements.map(requirement => requirement.model);
    expect((await assertRunCredentials(deps, prepared, { cwd: project })).credentials).toEqual([]);

    // The run pins the native default and accepts the stored key the install spends for Google.
    expect(runModels).toEqual(['google/native-default']);
    // Doctor checks the tier it can name and nothing for the node, so it passes too.
    expect([...(selection.models.get('fixture-pi') ?? [])]).toEqual(['x']);
    expect(printed).toContain('✓ fixture-pi (x): backend credentials: usable for x');
    expect(printed).toContain('✓ Assistant login: fixture-pi: usable');
    expect(printed).not.toContain('google/native-default');
    expect(printed).not.toContain('✗');
    expect(exit).toBe(0);
  } finally {
    await closeDatabase();
  }
});

test('the Assistant login row checks the model a tier binds to the default assistant', async () => {
  registerPiLikeProvider();
  await homeConfig('fixture-pi');
  await writeFile(join(project, '.archon/config.yaml'), tierOnlyPi);
  await workflow('  - id: shell\n    bash: "true"\n');
  const { exit, printed } = await focusedDoctor();
  expect(printed).toContain('✓ Assistant login: fixture-pi: usable');
  expect(printed).not.toContain('requires a model');
  expect(exit).toBe(0);
});

test("setup's diagnostics check the model doctor resolves in the setup target", async () => {
  registerFixtureProvider();
  registerPiLikeProvider();
  await homeConfig('fixture');
  await writeFile(
    join(project, '.archon/config.yaml'),
    `${configText}tiers:\n  large:\n    provider: fixture-pi\n    model: x\n`
  );
  // `archon setup --cwd` targets a repository other than the process directory.
  process.chdir(root);
  expect(await diagnoseWithSelectedModels(project)('fixture-pi')).toEqual([
    { label: 'fixture-pi (x): backend credentials', status: 'pass', message: 'usable for x' },
  ]);
});

test('a provider nothing selects is listed as unused and not diagnosed', async () => {
  registerFixtureProvider();
  registerPiLikeProvider();
  await homeConfig('fixture');
  await workflow('  - id: ai\n    prompt: hello\n');
  const { exit, printed } = await focusedDoctor();
  expect(diagnosed).toContain('fixture');
  expect(diagnosed).not.toContain('fixture-pi');
  expect(printed).toContain('○ fixture-pi diagnostics: present but unused');
  expect(exit).toBe(0);
});

test('doctor, setup and preflight agree on a stored Pi credential', async () => {
  process.env.DATABASE_URL = '';
  process.env.ARCHON_USER_ID = 'doctor-user';
  clearRegistry();
  registerFixtureProvider();
  registerPiLikeProvider('google/native-default', 'pi');
  await homeConfig('fixture');
  await writeFile(
    join(project, '.archon/config.yaml'),
    `${configText}tiers:\n  large:\n    provider: pi\n    model: google/model\n`
  );
  await workflow('  - id: ai\n    model: large\n    prompt: hello\n');
  await closeDatabase();
  try {
    const user = await findOrCreateUserByPlatformIdentity('cli', 'doctor-user', 'doctor-user');
    await saveCredential({
      vendor: 'google',
      name: 'work',
      kind: 'api_key',
      apiKey: 'not-a-real-key',
    });
    await setDefault({ vendor: 'google', projectKey: null, name: 'work', setBy: 'operator' });
    readPrefs = readInstallUserAiPrefs;
    const deps = createWorkflowDeps();
    const { workflows } = await discoverWorkflowsWithConfig(project, () => loadConfig(project));
    const probe = workflows.find(({ workflow }) => workflow.name === 'probe');
    if (!probe) throw new Error('probe did not load');
    const prepared = await prepareRunAiConfiguration(deps, probe.workflow, project, {
      userId: user.id,
    });
    expect((await assertRunCredentials(deps, prepared, { cwd: project })).credentials).toEqual([]);
    expect((await focusedDoctor()).exit).toBe(0);
    expect((await diagnoseWithSelectedModels(project)('pi'))[0].status).toBe('pass');
    await writeFile(join(project, '.archon/config.yaml'), configText);
    await workflow('  - id: ai\n    provider: pi\n    prompt: hello\n');
    clearConfigCache();
    const modelLess = await focusedDoctor();
    expect(modelLess.exit).toBe(0);
    expect(modelLess.printed).toContain(
      "✓ pi: backend credentials: Stored credential 'work': usable"
    );
    await removeCredential('google', 'work');
    expect((await focusedDoctor()).exit).toBe(1);
    await expect(assertRunCredentials(deps, prepared, { cwd: project })).rejects.toThrow();
  } finally {
    await closeDatabase();
  }
});
