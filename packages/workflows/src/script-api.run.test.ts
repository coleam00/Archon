// @archon-test-isolated
/**
 * `archon:script` at the run boundary: a named script and an inline script import the
 * module the engine provides, in a project with no node_modules, through the real
 * executor. The preload that carries it changes nothing else about how a script runs.
 */
import { makeDeps, makePlatform } from './child-runs/test-utils';
import { InMemoryStore } from './child-runs/test-store';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RUN_ARTIFACTS_ENGINE_SUBDIR } from '@archon/paths';
import { removeTempTree } from '@archon/paths/test-utils';
import { executeWorkflow } from './executor';
import { shortError } from './short-error';
import { discoverWorkflows } from './workflow-discovery';

let cwd: string;
const originalArchonHome = process.env.ARCHON_HOME;
const originalCli = process.env.ARCHON_CLI_COMMAND;

beforeEach(async () => {
  cwd = join(tmpdir(), `script-api-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(join(cwd, '.archon', 'workflows'), { recursive: true });
  await mkdir(join(cwd, '.archon', 'scripts'), { recursive: true });
  process.env.ARCHON_HOME = join(cwd, 'home');
});

afterEach(async () => {
  await removeTempTree(cwd);
  if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalArchonHome;
  if (originalCli === undefined) delete process.env.ARCHON_CLI_COMMAND;
  else process.env.ARCHON_CLI_COMMAND = originalCli;
});

test('a named and an inline script import archon:script, and nothing else changes', async () => {
  // Bun would load this into a script started in the checkout without --no-env-file.
  await writeFile(join(cwd, '.env'), 'ARCHON_SCRIPT_API_CANARY=leaked\n');
  await writeFile(
    join(cwd, '.archon', 'scripts', 'report.ts'),
    `import { artifactsDir, emit, input, outcomes, runId } from 'archon:script';
// A process this script starts is not given the module.
const child = Bun.spawnSync([process.execPath, '--no-env-file', '-e', "await import('archon:script')"]);
emit({
  name: input('my-name'),
  run: runId() === process.env.WORKFLOW_ID,
  artifacts: artifactsDir(),
  listed: outcomes().nodes.map(node => node.node_id),
  canary: process.env.ARCHON_SCRIPT_API_CANARY ?? null,
  childImports: child.exitCode === 0,
});
`
  );
  await writeFile(
    join(cwd, '.archon', 'workflows', 'host.yaml'),
    `name: host
description: scripts that use the host API
nodes:
  - id: plain
    runtime: bun
    script: |
      console.log(JSON.stringify({ canary: process.env.ARCHON_SCRIPT_API_CANARY ?? null }))
  - id: named
    depends_on: [plain]
    runtime: bun
    script: report
    with:
      my-name: bound value
  - id: inline
    depends_on: [named]
    runtime: bun
    script: |
      import { emit, input, refuse } from 'archon:script';
      if (input('flag') !== 'true') refuse('flag was not bound');
      else emit({ ok: true });
    with:
      flag: true
`
  );
  const { workflows, errors } = await discoverWorkflows(cwd, {
    loadDefaults: false,
  });
  const host = workflows.find(found => found.workflow.name === 'host')?.workflow;
  if (!host) throw new Error(`host not discovered: ${JSON.stringify(errors)}`);
  const store = new InMemoryStore();

  const result = await executeWorkflow(
    makeDeps(store),
    makePlatform(),
    'conv-plat',
    cwd,
    host,
    'goal',
    { conversationId: 'conv-db' },
    { baseBranch: 'main' }
  );

  const output = (step: string): unknown => {
    const event = store.events.find(e => e.event_type === 'node_completed' && e.step_name === step);
    return JSON.parse(String(event?.data?.node_output));
  };
  expect(result.success).toBe(true);
  expect(output('plain')).toEqual({ canary: null });
  const named = output('named') as Record<string, unknown>;
  expect(named).toEqual({
    name: 'bound value',
    run: true,
    artifacts: expect.any(String),
    listed: ['plain', 'named', 'inline'],
    canary: null,
    childImports: false,
  });
  expect(output('inline')).toEqual({ ok: true });
  // One file per content, however many nodes the run launches.
  expect(
    await readdir(join(String(named.artifacts), RUN_ARTIFACTS_ENGINE_SUBDIR, 'script-api'))
  ).toHaveLength(1);
});

/** Discover `name` from the scratch project, failing with discovery's errors. */
async function discovered(name: string) {
  const { workflows, errors } = await discoverWorkflows(cwd, {
    loadDefaults: false,
  });
  const found = workflows.find(entry => entry.workflow.name === name)?.workflow;
  if (!found) throw new Error(`${name} not discovered: ${JSON.stringify(errors)}`);
  return found;
}

const readRepository = `  - id: read
    runtime: bun
    script: |
      import { emit, repository } from 'archon:script';
      emit({ repository: repository() });
`;

test("a script node is told its project's registered repository, and no node sees its credential", async () => {
  // A standalone workflow: no pack, so nothing but the registration names the repository.
  await writeFile(
    join(cwd, '.archon', 'workflows', 'repo.yaml'),
    `name: repo
description: reads the run's repository
nodes:
${readRepository}  - id: dump
    bash: env
`
  );
  // The checkout's own origin, on the same host, names another repository: it is never read.
  for (const args of [
    ['init', '-q', cwd],
    ['-C', cwd, 'remote', 'add', 'origin', 'https://forge.example:443/team/other.git'],
  ])
    expect(Bun.spawnSync(['git', ...args]).exitCode).toBe(0);
  // Stands in for \`archon\`: resolves only the registered URL, whole (its port included)
  // and without its credential, into a repository whose bare host owns the claim.
  const host = join(cwd, 'host.ts');
  await writeFile(
    host,
    `import { readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const remote = JSON.parse(readFileSync(args.at(-1)!, 'utf8')).remote;
const known = remote === 'https://forge.example:443/team/repo.git';
process.stdout.write(JSON.stringify(known
  ? { operationId: 'x', ok: true, result: { op: 'resolve', value: { kind: 'resolved', forge: 'fake',
      repo: { host: 'forge.example:443', path: 'team/repo', hostClaim: true }, plugin: { name: 'fake', version: '1' } } } }
  : { operationId: 'x', ok: false, error: { kind: 'invalid_request', message: 'unexpected ' + remote } }));
process.exitCode = known ? 0 : 1;
`
  );
  const store = Object.assign(new InMemoryStore(), {
    getCodebase: async (id: string) => ({
      id,
      name: 'project',
      repository_url: 'https://archon:s3cret-token@forge.example:443/team/repo.git',
      default_cwd: cwd,
      kind: 'repo' as const,
    }),
  });
  process.env.ARCHON_CLI_COMMAND = JSON.stringify([process.execPath, '--no-env-file', host]);
  const result = await executeWorkflow(
    makeDeps(store),
    makePlatform(),
    'conv-plat',
    cwd,
    await discovered('repo'),
    'goal',
    { conversationId: 'conv-db' },
    { baseBranch: 'main', codebaseId: 'cb-1' }
  );
  expect(result.success).toBe(true);

  const output = (step: string): string =>
    String(
      store.events.find(e => e.event_type === 'node_completed' && e.step_name === step)?.data
        ?.node_output
    );
  expect(JSON.parse(output('read'))).toEqual({
    repository: { host: 'forge.example:443', path: 'team/repo', hostClaim: true },
  });
  expect(output('dump')).toContain('ARCHON_RUN_REPOSITORY=');
  expect(JSON.stringify(store.events)).not.toContain('s3cret-token');
});

test.each([
  ['an unregistered run', undefined],
  ['a registered folder with no repository URL', 'folder-1'],
] as const)(
  "a script node of %s is told no repository, whatever its checkout's remotes",
  async (_label, codebaseId) => {
    expect(Bun.spawnSync(['git', 'init', '-q', cwd]).exitCode).toBe(0);
    expect(
      Bun.spawnSync([
        'git',
        '-C',
        cwd,
        'remote',
        'add',
        'origin',
        'https://github.com/team/repo.git',
      ]).exitCode
    ).toBe(0);
    await writeFile(
      join(cwd, '.archon', 'workflows', 'repo.yaml'),
      `name: repo
description: reads the run's repository
nodes:
${readRepository}`
    );
    const store = Object.assign(new InMemoryStore(), {
      getCodebase: async (id: string) => ({
        id,
        name: 'notes',
        repository_url: null,
        default_cwd: cwd,
        kind: 'folder' as const,
      }),
    });

    const result = await executeWorkflow(
      makeDeps(store),
      makePlatform(),
      'conv-plat',
      cwd,
      await discovered('repo'),
      'goal',
      { conversationId: 'conv-db' },
      { baseBranch: 'main', ...(codebaseId === undefined ? {} : { codebaseId }) }
    );

    expect(result.success).toBe(true);
    const event = store.events.find(
      e => e.event_type === 'node_completed' && e.step_name === 'read'
    );
    expect(JSON.parse(String(event?.data?.node_output))).toEqual({ repository: null });
  }
);

test('the reason of a script that ends on a forge error keeps its message and its remedy', async () => {
  const message = 'the credential for forge.example is missing on forge.example/team/repo#7';
  const remedy = `Connect your login: ${'one more thing to do, '.repeat(9)}then run it again.`;
  const host = join(cwd, 'host.ts');
  await writeFile(
    host,
    `process.stdout.write(JSON.stringify(${JSON.stringify({
      operationId: 'x',
      ok: false,
      error: { kind: 'no_credential', message },
      mutation: { op: 'pr.merge', outcome: 'refused' },
      remedy,
    })}));
process.exitCode = 1;
`
  );
  process.env.ARCHON_CLI_COMMAND = JSON.stringify([process.execPath, '--no-env-file', host]);
  // As long a path as a pack's script has in a run, so the calls alone fill a short reason.
  const script = `merge-${'x'.repeat(120)}`;
  // Each call is assigned before it is returned: Bun drops the frame of a call in tail position.
  await writeFile(
    join(cwd, '.archon', 'scripts', `${script}.ts`),
    `import { forge } from 'archon:script';
const merge = () => { const merged = forge('pr.merge', {} as never); return merged; };
const land = () => { const landed = merge(); return landed; };
const main = () => { const done = land(); return done; };
const result = main();
console.log(result);
`
  );
  await writeFile(
    join(cwd, '.archon', 'workflows', 'merge.yaml'),
    `name: merge
description: ends on a forge error
nodes:
  - id: merge
    runtime: bun
    script: ${script}
`
  );
  const store = new InMemoryStore();

  await executeWorkflow(
    makeDeps(store),
    makePlatform(),
    'conv-plat',
    cwd,
    await discovered('merge'),
    'goal',
    { conversationId: 'conv-db' },
    { baseBranch: 'main' }
  );

  const failed = store.events.find(e => e.event_type === 'node_failed');
  const reason = shortError(String(failed?.data?.error), 'run-1');
  expect(reason).toContain(`forge pr.merge refused: ${message}. ${remedy}`);
});
