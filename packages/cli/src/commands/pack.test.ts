/**
 * `archon pack bindings` against a minimal fixture pack, discovered from a real project
 * folder: what it writes is read back with the schemas of the loaders that consume it.
 */
import * as codebaseDb from '@archon/core/db/codebases';
import { closeDatabase } from '@archon/core/db/connection';
import { findOrCreateUserByPlatformIdentity } from '@archon/core/db/users';
import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { githubSourceBinding } from '@archon/adapters/forge/github/source-config';
import { getEventsPath } from '@archon/core/workflows/event-files';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
import type { ConfiguredBinding } from '@archon/workflows/webhook-source-plugin';
import { defaultPlatformPolicies } from '@archon/adapters/platform-policies';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import { readOrderBindings, readWatchedBindings } from '@archon/core/workflows/trigger-files';
import { registeredProjectKeyForPath } from '@archon/core/services/codebase-checkout-resolver';
import {
  readAsksSettledBindings,
  readOnBindings,
  runEndStarts,
} from '@archon/core/workflows/run-ended';
import type { WorkflowItem, WorkflowRun } from '@archon/workflows/schemas/workflow-run';

/** The run-ended bindings that read in `directory`. */
const runEndedIn = async (directory: string) =>
  (await readOnBindings(directory)).bindings.flatMap(entry =>
    entry.kind === 'runEnded' ? [entry] : []
  );
import { FileStoreUnsupportedError } from '@archon/workflows/file-store';
import { removeTempTree } from '@archon/paths/test-utils';
import { parseArgs } from 'node:util';
import { shellWord } from '@archon/paths/shell-word';
import { cliArgOptions } from '../args';
import { runPack } from '../routes/commands';
import { packCommand, type PackBindingsOptions } from './pack';
import { appliedJson } from './pack-apply';
import { fileText } from './pack-generated';
import { packTreePath, receiptPath } from '@archon/plugin-manifest/store';
import {
  type SourceReceiptAcceptance,
  triggerConfigSchema,
} from '@archon/workflows/schemas/resource-start';
import {
  installedScheduleInterval,
  listNativeSchedules,
  scheduleId,
  type NativeScheduleOptions,
  type RunCommand,
} from '../triggers/native-schedule';
import { timerConfigPath } from '../triggers/timer-job';
import { installTimer, scheduleTimer } from './trigger-schedule';
import { captureCli, captureCommand } from '../test-support/command';
import { OPERATOR_CALLER } from '../utils/cli-caller';

/** The binding of a generated event file as the GitHub source plugin runs it. */
async function acceptedBinding(id: string) {
  const accepted = githubSourceBinding((await readJson(await fileFor(id))) as ConfiguredBinding);
  if ('refused' in accepted) throw new Error(JSON.stringify(accepted.refused));
  return accepted.binding;
}

const DECLARATION = `bindings:
  sweep:
    workflow: fixture-sweep
    resource: sweep
    capacity: 2
    overlap: skip
    isolation: { kind: worktree }
    schedule: { interval_seconds: 600 }
    inputs:
      repo_host: { repo: host }
      repo_path: { repo: path }
      sweep_binding: { binding: sweep }
      mode: fast
  after:
    workflow: fixture-sweep
    resource: after
    resource_scope: host
    overlap: queue
    schedule: { interval_seconds: 60 }
    inputs:
      sweep_binding: { binding: sweep }
  follow-up:
    workflow: fixture-sweep
    resource: follow-up
    overlap: queue
    item: { field: number, prefix: issue- }
  opened:
    workflow: fixture-sweep
    resource: opened
    overlap: queue
    event:
      kind: issue.lifecycle
      actions: [opened]
    item: { field: subject.number, prefix: issue- }
    inputs:
      number: { event: subject.number }
      mode: slow
`;

let root: string;
let cwd: string;
let out: string;
/** Who `options` binds as: no user this install knows, until `asKnownUser`. */
let runAs: string;
let logSpy: ReturnType<typeof spyOn>;
const originalArchonHome = process.env.ARCHON_HOME;
const originalDefaultAssistant = process.env.DEFAULT_AI_ASSISTANT;
const originalUserId = process.env.ARCHON_USER_ID;
const originalTriggerHost = process.env.ARCHON_TRIGGER_HOST;

// `fixture-plan` ends with an outcome; `build` starts `fixture-build` from it.
const RUN_ENDED_DECLARATION = `bindings:
  build:
    workflow: fixture-build
    resource: build
    capacity: 2
    overlap: queue
    isolation: { kind: in-place }
    run_ended: { workflow: fixture-plan, outcome: [planned, blocked] }
    inputs:
      plan: { result: /plan }
      issue: { input: issue }
      mode: fast
`;

const PLAN_WORKFLOW = `name: fixture-plan
description: d
inputs:
  issue: { required: true }
returns: { node: decide, outcome: outcome }
nodes:
  - id: decide
    bash: echo '{"outcome":"planned","plan":"p"}'
    output_format:
      type: object
      properties:
        outcome: { type: string, enum: [planned, blocked] }
        plan: { type: string }
      required: [outcome, plan]
`;

const BUILD_WORKFLOW = `name: fixture-build
description: d
inputs:
  plan: { required: true }
  issue: { required: true }
  mode: {}
nodes:
  - id: a
    bash: echo hi
`;

// `fixture-ask` leaves asks; `build-again` starts `fixture-build` in its checkout once they are answered.
const ASKS_SETTLED_DECLARATION = `bindings:
  build-again:
    workflow: fixture-build
    resource: build
    overlap: queue
    asks_settled: { workflow: fixture-ask, settled: answered, checkout: asking-run }
    inputs:
      plan: { answers: true }
      issue: { input: issue }
`;

const ASK_WORKFLOW = `name: fixture-ask
description: d
inputs:
  issue: { required: true }
returns: { node: decide, asks: asks }
nodes:
  - id: decide
    bash: echo '{"asks":[]}'
    output_format:
      type: object
      properties:
        summary: { type: string }
`;

async function writeWorkflow(packDir: string, name: string, body: string): Promise<void> {
  await mkdir(join(packDir, name), { recursive: true });
  await writeFile(join(packDir, name, `${name}.yaml`), body);
}

async function writePack(declaration: string, dir: string = cwd): Promise<void> {
  const pack = join(dir, '.archon', 'workflows', 'fixture');
  // The fixture pack is the whole subject: keep the bundled packs out of discovery.
  await mkdir(join(dir, '.archon'), { recursive: true });
  await writeFile(
    join(dir, '.archon', 'config.yaml'),
    'defaults:\n  loadDefaultWorkflows: false\n  loadDefaultCommands: false\n'
  );
  await mkdir(join(pack, '.pack'), { recursive: true });
  await writeFile(join(pack, '.pack', 'pack.yaml'), declaration);
  await writeWorkflow(
    pack,
    'fixture-sweep',
    'name: fixture-sweep\ndescription: d\nnodes:\n  - id: a\n    bash: echo hi\n'
  );
  await writeWorkflow(pack, 'fixture-plan', PLAN_WORKFLOW);
  await writeWorkflow(pack, 'fixture-build', BUILD_WORKFLOW);
  await writeWorkflow(pack, 'fixture-ask', ASK_WORKFLOW);
}

function options(extra: Partial<PackBindingsOptions> = {}): PackBindingsOptions {
  return {
    cwd,
    repo: 'git.example.com/acme/widgets',
    host: 'host-1',
    runAs,
    out,
    ...extra,
  };
}

/** Bind as a user the install knows, which a run-ended or asks-settled file must name. */
async function asKnownUser(): Promise<void> {
  const user = await findOrCreateUserByPlatformIdentity('cli', 'pack-operator', 'pack-operator');
  if (!user) throw new Error('Expected a user');
  runAs = user.id;
}

/** git in `dir`: the checkout whose remote a defaulted --cwd is matched against. */
function git(dir: string, ...args: string[]): void {
  execFileSync('git', ['-C', dir, ...args]);
}

/** `run` with the process in `dir`, where a defaulted --cwd looks for the checkout. */
async function inDirectory<T>(dir: string, run: () => Promise<T>): Promise<T> {
  const previous = process.cwd();
  process.chdir(dir);
  try {
    return await run();
  } finally {
    process.chdir(previous);
  }
}

async function readJson(name: string): Promise<unknown> {
  return JSON.parse(await readFile(join(out, name), 'utf8')) as unknown;
}

/** The plugin binding an event binding's file holds. */
/** The one written file for a binding id; its name carries a digest of the identity. */
async function fileFor(id: string): Promise<string> {
  const [file, ...others] = (await readdir(out)).filter(name => name.includes(`-${id}-`));
  if (file === undefined || others.length > 0) throw new Error(`expected one file for ${id}`);
  return file;
}

beforeEach(async () => {
  // Loading the project's config needs the policies a CLI route installs.
  setPlatformPolicies(defaultPlatformPolicies);
  root = await mkdtemp(join(tmpdir(), 'pack-bindings-'));
  cwd = join(root, 'checkout');
  // A space in the path: the printed commands must still pass it as one argument.
  out = join(root, 'binding files');
  runAs = 'user-1';
  process.env.ARCHON_HOME = join(root, 'home');
  // The CLI identity a defaulted --run-as resolves, whatever the shell's $USER is.
  process.env.ARCHON_USER_ID = 'pack-operator';
  // A shell's server host would replace the host-name default; an empty value is unset.
  process.env.ARCHON_TRIGGER_HOST = '';
  // A shell's provider default would make config loading require a provider
  // this test never registers. An empty value counts as unset. The hostile
  // value first stands in for a developer's shell: CI leaves the key unset, so
  // without it CI would stay green if the clear below were removed.
  process.env.DEFAULT_AI_ASSISTANT = 'claude';
  process.env.DEFAULT_AI_ASSISTANT = '';
  logSpy = spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(async () => {
  logSpy.mockRestore();
  // A check reads the scratch home's codebase records; close the database before it goes.
  await closeDatabase();
  await removeTempTree(root);
  if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalArchonHome;
  if (originalDefaultAssistant === undefined) delete process.env.DEFAULT_AI_ASSISTANT;
  else process.env.DEFAULT_AI_ASSISTANT = originalDefaultAssistant;
  if (originalUserId === undefined) delete process.env.ARCHON_USER_ID;
  else process.env.ARCHON_USER_ID = originalUserId;
  if (originalTriggerHost === undefined) delete process.env.ARCHON_TRIGGER_HOST;
  else process.env.ARCHON_TRIGGER_HOST = originalTriggerHost;
});

/** What `pack bindings --apply` printed with --json. */
async function appliedOf(run: () => Promise<void>) {
  let json = '';
  const write = spyOn(process.stdout, 'write').mockImplementation(((
    chunk: string | Uint8Array,
    ...rest: unknown[]
  ) => {
    json += typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
    (rest.find(arg => typeof arg === 'function') as (() => void) | undefined)?.();
    return true;
  }) as typeof process.stdout.write);
  try {
    await run();
  } finally {
    write.mockRestore();
  }
  return (
    JSON.parse(json.slice(json.lastIndexOf('\n{\n') + 1)) as {
      applied: ReturnType<typeof appliedJson>;
    }
  ).applied;
}

describe('archon pack bindings', () => {
  it('writes a timer binding the timer loader accepts, with sibling references resolved', async () => {
    await writePack(DECLARATION);
    await packCommand('bindings', ['fixture'], options({ only: 'sweep,after' }));

    expect((await readdir(out)).length).toBe(2);
    const sweepFile = await fileFor('sweep');
    const sweepName = sweepFile.replace(/\.json$/, '');
    const sweepPath = join(out, sweepFile);
    expect(triggerConfigSchema.parse(await readJson(sweepFile))).toEqual({
      version: 1,
      sourceInstanceId: sweepName,
      binding: {
        bindingId: sweepName,
        bindingRevision: null,
        hostId: 'host-1',
        runAsUserId: 'user-1',
        resource: 'fixture:git.example.com/acme/widgets:sweep',
        capacity: 2,
        overlap: 'skip',
        launch: {
          cwd,
          workflowName: 'fixture-sweep',
          inputs: {
            repo_host: 'git.example.com',
            repo_path: 'acme/widgets',
            sweep_binding: sweepPath,
            mode: 'fast',
          },
          isolation: { kind: 'worktree' },
        },
      },
      schedule: { intervalSeconds: 600, runAtLoad: false },
      // A folder copy of a pack has no recorded commit, so no version.
      pack: {
        key: 'fixture',
        repository: 'git.example.com/acme/widgets',
        binding: 'sweep',
        digest: expect.any(String),
      },
    });
    const after = triggerConfigSchema.parse(await readJson(await fileFor('after')));
    expect(after.binding.resource).toBe('fixture:host-1:after');
    expect(after.binding.launch.inputs).toEqual({ sweep_binding: sweepPath });
    const printed = logSpy.mock.calls.flat().join('\n');
    expect(printed).toContain(`archon trigger fire --binding ${shellWord(sweepPath)}`);
    expect(printed).toContain(`archon trigger schedule install --config ${shellWord(sweepPath)}`);
  });

  it('writes a fire-only binding as a trigger fire file with no schedule', async () => {
    await writePack(DECLARATION);
    await packCommand('bindings', ['fixture'], options({ only: 'follow-up' }));

    const file = await fileFor('follow-up');
    const config = triggerConfigSchema.parse(await readJson(file));
    expect(config.schedule).toBeUndefined();
    expect(config.item).toEqual({ field: 'number', prefix: 'issue-' });
    expect(config.binding.resource).toBe('fixture:git.example.com/acme/widgets:follow-up');
    const printed = logSpy.mock.calls.flat().join('\n');
    expect(printed).toContain('Fire-only bindings');
    expect(printed).toContain(`archon trigger fire --binding ${shellWord(join(out, file))}`);
    expect(printed).not.toContain('schedule install');
  });

  it('writes an event binding the GitHub source plugin accepts', async () => {
    await writePack(DECLARATION);
    await packCommand(
      'bindings',
      ['fixture'],
      options({ repo: 'github.com/acme/widgets', only: 'opened' })
    );

    const file = await fileFor('opened');
    const written = (await readJson(file)) as { version: unknown; binding: unknown; pack: unknown };
    expect(written.version).toBe(1);
    // The plugin's binding, with the provenance beside it in the file only.
    expect(written.pack).toEqual({
      key: 'fixture',
      repository: 'github.com/acme/widgets',
      binding: 'opened',
      digest: expect.any(String),
    });
    const accepted = await acceptedBinding('opened');
    expect(accepted).toMatchObject({
      bindingId: file.replace(/\.json$/, ''),
      resource: 'fixture:github.com/acme/widgets:opened',
      launch: { workflowName: 'fixture-sweep', inputs: { mode: 'slow' } },
      selector: {
        kind: 'issue.lifecycle',
        actions: ['opened'],
        repository: { host: 'github.com', path: 'acme/widgets' },
      },
      inputMapping: { number: { source: 'field', field: 'subject.number' } },
    });
    expect(accepted.item).toEqual({ field: 'subject.number', prefix: 'issue-' });
  });

  it('writes an event binding that wakes a wait, with the met wait as an input', async () => {
    const WAKE = `bindings:
  checks-done:
    workflow: fixture-build
    resource: build
    overlap: queue
    event:
      kind: check.changed
      actions: [changed]
    wake: { workflow: fixture-plan, wait: checks, about: check.revision }
    inputs:
      plan: { wait: true }
      issue: { event: check.revision }
`;
    await writePack(WAKE);
    await packCommand('bindings', ['fixture'], options({ repo: 'github.com/acme/widgets' }));
    const binding = await acceptedBinding('checks-done');
    expect(binding.wake).toEqual({
      workflow: 'fixture-plan',
      wait: 'checks',
      about: { field: 'check.revision' },
      input: 'plan',
    });
    expect(binding.inputMapping).toEqual({
      issue: { source: 'field', field: 'check.revision' },
    });

    // The met wait exists only for a binding that wakes one.
    await writePack(WAKE.replace(/    wake: .*\n/, ''));
    await expect(packCommand('bindings', ['fixture'], options())).rejects.toThrow(
      "input 'plan' reads the met wait, but only an event binding with wake has one"
    );
  });

  it("writes a wake binding that carries the waiting run's inputs, the item's answers and its checkout", async () => {
    // `fixture-plan` waits; `fixture-build` is started, and declares `mode`, which the
    // waiting `fixture-plan` does not.
    const WAKE = `bindings:
  checks-done:
    workflow: fixture-build
    resource: build
    overlap: queue
    event:
      kind: check.changed
      actions: [changed]
    wake: { workflow: fixture-plan, wait: checks, about: check.revision, checkout: waiting-run }
    inputs:
      issue: { input: issue }
      plan: { item: answers }
`;
    const github = () => options({ repo: 'github.com/acme/widgets' });
    await writePack(WAKE);
    await packCommand('bindings', ['fixture'], github());
    const binding = await acceptedBinding('checks-done');
    expect(binding.wake).toEqual({
      workflow: 'fixture-plan',
      wait: 'checks',
      about: { field: 'check.revision' },
      inputs: { issue: { input: 'issue' }, plan: { item: 'answers' } },
      checkout: 'waiting-run',
    });
    expect(binding.inputMapping).toEqual({});

    // The read is of the waiting run, so the started workflow's declaration does not count.
    await writePack(WAKE.replace('issue: { input: issue }', 'mode: { input: mode }'));
    await expect(
      packCommand('bindings', ['fixture'], { ...github(), force: true })
    ).rejects.toThrow(
      "Binding 'checks-done': input 'mode' reads 'mode', which 'fixture-plan' does not declare"
    );
    // A waiting run's result is not kept for the start a wake makes.
    await writePack(WAKE.replace('{ input: issue }', '{ result: /plan }'));
    await expect(
      packCommand('bindings', ['fixture'], { ...github(), force: true })
    ).rejects.toThrow(
      "input 'issue' reads a result, but a wake start reads the waiting run's inputs, not its result"
    );
  });

  it('writes an event binding that starts on the pull request head, and refuses one that may match issues', async () => {
    const INSPECT = `bindings:
  inspect:
    workflow: fixture-build
    resource: build
    overlap: queue
    event:
      kind: label.changed
      actions: [added]
      predicates: [{ field: subject.kind, equals: pr }]
    checkout: pr-head
`;
    const github = () => options({ repo: 'github.com/acme/widgets' });
    await writePack(INSPECT);
    await packCommand('bindings', ['fixture'], github());
    const binding = await acceptedBinding('inspect');
    expect(binding.checkout).toBe('pr-head');

    await writePack(
      INSPECT.replace('      predicates: [{ field: subject.kind, equals: pr }]\n', '')
    );
    await expect(
      packCommand('bindings', ['fixture'], { ...github(), force: true })
    ).rejects.toThrow("Binding 'inspect' does not generate a valid GitHub source plugin binding");
  });

  it('refuses an event binding for a host the source plugin does not read, writing nothing', async () => {
    await writePack(DECLARATION);
    await expect(packCommand('bindings', ['fixture'], options())).rejects.toThrow(
      "Binding 'opened' does not generate a valid GitHub source plugin binding"
    );
    await expect(readdir(out)).rejects.toThrow();
  });

  it('gives distinct repositories distinct binding identities in one directory', async () => {
    await writePack(DECLARATION);
    const ids = new Set<string>();
    for (const repo of ['git.example.com/a-b/c', 'git.example.com/a/b-c', 'other.example/a/b-c']) {
      await packCommand('bindings', ['fixture'], options({ repo, only: 'sweep' }));
    }
    const files = await readdir(out);
    for (const file of files) {
      const config = triggerConfigSchema.parse(await readJson(file));
      ids.add(config.binding.bindingId).add(config.sourceInstanceId);
    }
    expect(files.length).toBe(3);
    expect(ids.size).toBe(3);
  });

  it('refuses a declaration that references an unknown sibling, naming the file', async () => {
    await writePack(DECLARATION.replace('{ binding: sweep }', '{ binding: missing }'));
    const run = packCommand('bindings', ['fixture'], options({ only: 'sweep' }));
    await expect(run).rejects.toThrow("names unknown binding 'missing'");
    await expect(run).rejects.toThrow('fixture/.pack/pack.yaml');
  });

  it('refuses to leave out a sibling whose file a selected binding names', async () => {
    await writePack(DECLARATION);
    await expect(packCommand('bindings', ['fixture'], options({ only: 'after' }))).rejects.toThrow(
      "Add 'sweep' to --only"
    );
    // Once the sibling's file exists, the reference has something to name.
    await packCommand('bindings', ['fixture'], options({ only: 'sweep' }));
    await packCommand('bindings', ['fixture'], options({ only: 'after' }));
    expect((await readdir(out)).length).toBe(2);
  });

  it('refuses to overwrite an existing file unless forced, and writes none of the set', async () => {
    await writePack(DECLARATION);
    await packCommand('bindings', ['fixture'], options({ only: 'sweep' }));
    const sweep = await fileFor('sweep');
    await writeFile(join(out, sweep), 'mine');

    await expect(
      packCommand('bindings', ['fixture'], options({ only: 'sweep,after' }))
    ).rejects.toThrow('Refusing to overwrite');
    expect(await readdir(out)).toEqual([sweep]);
    expect(await readFile(join(out, sweep), 'utf8')).toBe('mine');

    await packCommand('bindings', ['fixture'], options({ only: 'sweep,after', force: true }));
    expect(triggerConfigSchema.safeParse(await readJson(sweep)).success).toBe(true);
  });

  it('says when --force changes or drops the run config its starts will use', async () => {
    await writePack(DECLARATION);
    const runConfig = join(root, 'lane.yaml');
    await writeFile(runConfig, 'assistants: {}\n');
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await packCommand('bindings', ['fixture'], options({ only: 'sweep', config: runConfig }));
      await packCommand(
        'bindings',
        ['fixture'],
        options({ only: 'sweep', config: runConfig, force: true })
      );
      // Rewriting the same config says nothing.
      expect(warnSpy.mock.calls).toEqual([]);

      // Regenerating without it would otherwise put the lane back on the install's config.
      await packCommand('bindings', ['fixture'], options({ only: 'sweep', force: true }));
      expect(warnSpy.mock.calls.flat().join('\n')).toContain('removed its run config');
      expect(warnSpy.mock.calls.flat().join('\n')).toContain(runConfig);
      warnSpy.mockClear();

      await packCommand(
        'bindings',
        ['fixture'],
        options({ only: 'sweep', config: runConfig, force: true })
      );
      expect(warnSpy.mock.calls.flat().join('\n')).toContain('added run config');
    } finally {
      warnSpy.mockRestore();
    }
  });
  it.each([
    [{ only: 'nope' }, "--only names 'nope'"],
    [{ repo: 'acme/widgets' }, '--repo must be <host>/<owner>/<name>'],
    [{ repo: 'nas.example:0/acme/widgets', only: 'sweep' }, 'nas.example:0'],
    [{ repo: 'nas.example:65536/acme/widgets', only: 'sweep' }, '65536'],
  ])('refuses %p', async (extra, reason) => {
    await writePack(DECLARATION);
    await expect(packCommand('bindings', ['fixture'], options(extra))).rejects.toThrow(reason);
  });

  it('defaults --host, --run-as, --cwd and --out on this machine and prints each', async () => {
    await writePack(DECLARATION);
    git(cwd, 'init', '-q');
    git(cwd, 'remote', 'add', 'origin', 'git@github.com:Acme/Widgets.git');
    const sub = join(cwd, 'nested');
    await mkdir(sub);
    const run = (extra: Partial<PackBindingsOptions> = {}): Promise<void> =>
      inDirectory(sub, () =>
        packCommand('bindings', ['fixture'], {
          repo: 'github.com/acme/widgets',
          only: 'sweep',
          ...extra,
        })
      );

    await run();

    const user = await findOrCreateUserByPlatformIdentity('cli', 'pack-operator', 'pack-operator');
    const folder = join(process.env.ARCHON_HOME ?? '', 'bindings', 'acme', 'widgets');
    const [file] = await readdir(folder);
    const { binding } = triggerConfigSchema.parse(
      JSON.parse(await readFile(join(folder, file ?? ''), 'utf8'))
    );
    expect(binding.hostId).toBe(hostname());
    expect(binding.runAsUserId).toBe(user?.id ?? '');
    // The checkout's root, not the directory the command ran in.
    expect(await realpath(binding.launch.cwd)).toBe(await realpath(cwd));
    const printed = logSpy.mock.calls.flat().join('\n');
    expect(printed).toContain(`--host defaulted to ${hostname()}`);
    expect(printed).toContain(`--run-as defaulted to ${user?.id ?? ''}`);
    expect(printed).toContain(`--cwd defaulted to ${binding.launch.cwd}`);
    expect(printed).toContain(`--out defaulted to ${folder}`);

    // The default folder keeps the refusal to replace a file, and --force.
    await expect(run()).rejects.toThrow('Refusing to overwrite');
    await run({ force: true });
  });

  // --cwd is left out, so each row passes only when the checkout's remote matches the host.
  it.each([
    ['nas.example:3864', 'https://nas.example:3864/acme/widgets.git', 'nas.example:3864'],
    ['nas.example:03864', 'https://nas.example:3864/acme/widgets.git', 'nas.example:3864'],
    ['nas.example:443', 'https://nas.example:443/acme/widgets.git', 'nas.example'],
    // Without a port the host keeps its spelling: the names of files already written hold it.
    ['NAS.example', 'https://nas.example/acme/widgets.git', 'NAS.example'],
  ])('binds --repo host %s in a checkout of %s as %s', async (host, origin, expected) => {
    await writePack(DECLARATION);
    git(cwd, 'init', '-q');
    git(cwd, 'remote', 'add', 'origin', origin);
    await inDirectory(cwd, () =>
      packCommand(
        'bindings',
        ['fixture'],
        options({ repo: `${host}/acme/widgets`, cwd: undefined, only: 'sweep' })
      )
    );
    const { pack } = triggerConfigSchema.parse(await readJson(await fileFor('sweep')));
    expect(pack?.repository).toBe(`${expected}/acme/widgets`);
  });

  it("reads a checkout on the forge's alternate SSH address as its repository, through the CLI", async () => {
    const clone = join(cwd, 'clone');
    await mkdir(clone, { recursive: true });
    await writePack(DECLARATION);
    git(cwd, 'init', '-q');
    git(cwd, 'remote', 'add', 'origin', 'ssh://git@ssh.github.com:443/acme/widgets.git');
    git(clone, 'init', '-q');
    git(clone, 'remote', 'add', 'origin', 'https://github.com/acme/widgets.git');
    // No alias source is set here: the route loader supplies the installed plugins'.
    const added = await captureCli(['project', 'add', '--path', cwd, '--cwd', cwd]);
    expect(added.status).toBe(0);
    const second = await captureCli(['project', 'add', '--path', clone, '--cwd', cwd]);
    expect(second.status).not.toBe(0);
    expect(second.output).toContain('a different clone of the same remote');

    const flags = '--repo github.com/acme/widgets --host h --run-as u --apply --dry-run'.split(' ');
    const bindings = await inDirectory(cwd, () =>
      captureCli(['pack', 'bindings', 'fixture', ...flags])
    );
    expect(bindings.output).toContain(`--cwd defaulted to ${await realpath(cwd)}`);
    expect(bindings.status).toBe(0);
  });

  it("defaults --host to the server's ARCHON_TRIGGER_HOST when the install names one", async () => {
    await writePack(DECLARATION);
    process.env.ARCHON_TRIGGER_HOST = 'server-host';
    await packCommand('bindings', ['fixture'], options({ host: undefined, only: 'sweep' }));
    const { binding } = triggerConfigSchema.parse(await readJson(await fileFor('sweep')));
    expect(binding.hostId).toBe('server-host');
    expect(logSpy.mock.calls.flat().join('\n')).toContain(
      '--host defaulted to server-host (ARCHON_TRIGGER_HOST).'
    );
  });

  it('lets each flag it passes win over its default, and prints no default for it', async () => {
    await writePack(DECLARATION);
    git(cwd, 'init', '-q');
    git(cwd, 'remote', 'add', 'origin', 'https://github.com/acme/widgets.git');
    await inDirectory(cwd, () =>
      packCommand(
        'bindings',
        ['fixture'],
        options({ repo: 'github.com/acme/widgets', only: 'sweep' })
      )
    );
    const { binding } = triggerConfigSchema.parse(await readJson(await fileFor('sweep')));
    expect([binding.hostId, binding.runAsUserId, binding.launch.cwd]).toEqual([
      'host-1',
      'user-1',
      cwd,
    ]);
    expect(logSpy.mock.calls.flat().join('\n')).not.toContain('defaulted');
  });

  it('asks for --cwd outside a checkout of --repo', async () => {
    await writePack(DECLARATION);
    git(cwd, 'init', '-q');
    git(cwd, 'remote', 'add', 'origin', 'https://github.com/acme/other.git');
    const { cwd: _given, ...rest } = options({ repo: 'github.com/acme/widgets' });
    await expect(
      inDirectory(cwd, () => packCommand('bindings', ['fixture'], rest))
    ).rejects.toThrow('Pass --cwd <checkout of github.com/acme/widgets>: no remote of');
  });

  it('refuses the live triggers directory (and a symlink to it) as --out without writing or deleting anything', async () => {
    await writePack(DECLARATION);
    const triggersDir = join(root, 'home', 'triggers');

    // Before triggersDir exists: every flag combination refuses and creates nothing.
    for (const extra of [
      {},
      { force: true },
      { apply: true },
      { apply: true, force: true },
      { apply: true, dryRun: true },
    ] satisfies Partial<PackBindingsOptions>[]) {
      await expect(
        packCommand('bindings', ['fixture'], options({ out: triggersDir, ...extra }))
      ).rejects.toThrow(/active at once.*--apply.*archon trigger add/);
      expect(existsSync(triggersDir)).toBe(false);
    }

    // With an existing file in triggersDir (and via a symlink to triggersDir): refuses and leaves it untouched.
    await mkdir(triggersDir, { recursive: true });
    const existing = join(triggersDir, 'hand-written.json');
    await writeFile(existing, '{"hand":true}\n');
    const linkDir = join(root, 'triggers-link');
    await symlink(triggersDir, linkDir);

    for (const targetOut of [triggersDir, linkDir]) {
      for (const extra of [
        {},
        { force: true },
        { apply: true },
        { apply: true, force: true },
        { apply: true, dryRun: true },
      ] satisfies Partial<PackBindingsOptions>[]) {
        await expect(
          packCommand('bindings', ['fixture'], options({ out: targetOut, ...extra }))
        ).rejects.toThrow(/active at once.*--apply.*archon trigger add/);
      }
    }
    expect(await readdir(triggersDir)).toEqual(['hand-written.json']);
    expect(await readFile(existing, 'utf8')).toBe('{"hand":true}\n');
  });

  it('refuses a pack that is not found or declares no bindings', async () => {
    await writePack('inputs:\n  tone: {}\n');
    const refusal = (code: string, message: string) => ({
      refusal: { code, message: expect.stringContaining(message) },
    });
    await expect(packCommand('bindings', ['absent'], options())).rejects.toMatchObject(
      refusal('unknown_pack', "No workflow pack 'absent'")
    );
    await expect(packCommand('bindings', ['fixture'], options())).rejects.toMatchObject(
      refusal('no_bindings', "Pack 'fixture' declares no bindings")
    );
  });

  it('refuses an --only id the pack does not declare', async () => {
    await writePack(DECLARATION);
    await expect(
      packCommand('bindings', ['fixture'], options({ only: 'nope' }))
    ).rejects.toMatchObject({
      refusal: { code: 'unknown_binding', message: expect.stringContaining("'nope'") },
    });
  });

  it('names a workflow file lying directly in the pack folder, and the path it belongs at', async () => {
    const rule = (workflow: string) =>
      `bindings:\n  hello: { workflow: ${workflow}, resource: hello, overlap: skip, inputs: {} }\n`;
    const refusal = async (pack: string): Promise<string> =>
      packCommand('bindings', [pack], options()).then(
        () => 'no refusal',
        (error: Error) => error.message
      );
    await writePack(rule('hello'));
    const workflows = join(cwd, '.archon', 'workflows');
    const hello = 'name: hello\ndescription: d\nnodes:\n  - id: a\n    bash: echo hi\n';
    await mkdir(join(workflows, 'mornings', '.pack'), { recursive: true });
    await writeFile(join(workflows, 'mornings', '.pack', 'pack.yaml'), rule('hello'));
    await writeFile(join(workflows, 'mornings', 'hello.yaml'), hello);

    const alone = await refusal('mornings');
    expect(alone).toContain(join(workflows, 'mornings', 'hello.yaml'));
    expect(alone).toContain(join(workflows, 'mornings', 'hello', 'hello.yaml'));
    expect(alone).not.toContain('No workflow pack');

    // Beside workflows that are the pack's, the binding's refusal says why this one is not.
    await rm(join(workflows, 'mornings'), { recursive: true });
    await writeFile(join(workflows, 'fixture', 'hello.yaml'), hello);
    const beside = await refusal('fixture');
    expect(beside).toContain("names workflow 'hello', which pack 'fixture' does not provide.");
    expect(beside).toContain(join(workflows, 'fixture', 'hello', 'hello.yaml'));
  });
});

describe('archon pack bindings: run-ended', () => {
  it('writes one trigger file per outcome to --out, mapping inputs from the ended run, and activates none', async () => {
    await asKnownUser();
    const source = join(root, 'pack source');
    const runConfig = join(root, 'run.yaml');
    await writeFile(runConfig, 'assistants: {}\n');
    await writePack(RUN_ENDED_DECLARATION, source);
    await mkdir(cwd, { recursive: true });
    await packCommand(
      'bindings',
      ['fixture'],
      options({ config: runConfig, workflowSource: source })
    );

    expect(existsSync(join(root, 'home', 'triggers'))).toBe(false);
    const bindings = await runEndedIn(out);
    expect(bindings.map(entry => entry.trigger.outcome).sort()).toEqual(['blocked', 'planned']);
    const printed = logSpy.mock.calls.flat().join('\n');
    for (const entry of bindings)
      expect(printed).toContain(`archon trigger add ${shellWord(entry.file)}`);
    for (const entry of bindings) {
      const name = basename(entry.file, '.json');
      expect(entry.sourceInstanceId).toBe(name);
      expect(entry.binding).toEqual({
        bindingId: name,
        bindingRevision: null,
        hostId: 'host-1',
        runAsUserId: runAs,
        resource: 'fixture:git.example.com/acme/widgets:build',
        capacity: 2,
        overlap: 'queue',
        launch: {
          cwd,
          workflowName: 'fixture-build',
          inputs: { mode: 'fast' },
          discoveryCwd: source,
          configSource: runConfig,
          isolation: { kind: 'in-place' },
        },
      });
      expect(entry.trigger).toEqual({
        workflowName: 'fixture-plan',
        outcome: entry.trigger.outcome,
        inputs: { plan: { result: '/plan' }, issue: { input: 'issue' } },
      });
    }
  });

  it('writes a linked binding into on.runEnded.linked, with the items it names and their entries', async () => {
    await asKnownUser();
    const declaration = RUN_ENDED_DECLARATION.replace(
      '[planned, blocked] }',
      'planned, linked: { kind: part_of, holder: from, items: /start } }'
    ).replace('{ input: issue }', '{ entry: /brief }');
    await writePack(declaration);
    await packCommand('bindings', ['fixture'], options());

    const [entry, ...rest] = await runEndedIn(out);
    expect(rest).toEqual([]);
    expect(entry?.trigger).toEqual({
      workflowName: 'fixture-plan',
      outcome: 'planned',
      linked: { kind: 'part_of', holder: 'from', items: '/start' },
      inputs: { plan: { result: '/plan' }, issue: { entry: '/brief' } },
    });
  });

  it('writes a linked binding that starts the workflow whose end fires it: it runs on other items', async () => {
    await asKnownUser();
    const declaration = RUN_ENDED_DECLARATION.replace(
      '[planned, blocked] }',
      'planned, linked: { kind: part_of, holder: from } }'
    )
      .replace('workflow: fixture-build', 'workflow: fixture-plan')
      // fixture-plan declares only `issue`, so the binding stays otherwise valid.
      .replace('      plan: { result: /plan }\n', '')
      .replace('      mode: fast\n', '');
    await writePack(declaration);
    await packCommand('bindings', ['fixture'], options());

    const [entry, ...rest] = await runEndedIn(out);
    expect(rest).toEqual([]);
    expect([entry?.binding.launch.workflowName, entry?.trigger.workflowName]).toEqual([
      'fixture-plan',
      'fixture-plan',
    ]);
    expect(entry?.trigger.linked).toEqual({ kind: 'part_of', holder: 'from' });
  });

  it.each([
    [
      'an ended workflow the pack lacks',
      RUN_ENDED_DECLARATION.replace('workflow: fixture-plan', 'workflow: absent'),
      "names workflow 'absent'",
    ],
    [
      'an outcome the ended workflow does not declare',
      RUN_ENDED_DECLARATION.replace('[planned, blocked]', '[planned, shipped]'),
      "outcome 'shipped' is not one",
    ],
    [
      'an input the ended workflow does not declare',
      RUN_ENDED_DECLARATION.replace('{ input: issue }', '{ input: title }'),
      "reads 'title'",
    ],
    [
      'a binding that starts the workflow whose end fires it',
      RUN_ENDED_DECLARATION.replace('workflow: fixture-build', 'workflow: fixture-plan'),
      'the workflow whose end fires it',
    ],
  ])('refuses %s, writing nothing', async (_case, declaration, reason) => {
    await asKnownUser();
    await writePack(declaration);
    await expect(packCommand('bindings', ['fixture'], options())).rejects.toThrow(reason);
    expect(existsSync(out)).toBe(false);
  });

  it('refuses a run-as user this install does not know, writing nothing', async () => {
    await writePack(RUN_ENDED_DECLARATION);
    await expect(packCommand('bindings', ['fixture'], options())).rejects.toThrow(
      "unknown run-as user 'user-1'"
    );
    expect(existsSync(out)).toBe(false);
  });

  it('refuses run-ended bindings on the file store, writing nothing, also in a dry run', async () => {
    await writePack(RUN_ENDED_DECLARATION);
    await mkdir(join(root, 'home'), { recursive: true });
    await writeFile(join(root, 'home', 'config.yaml'), 'store: files\n');
    const databaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = '';
    const refusal = async (extra: Partial<PackBindingsOptions>) => {
      const error = await packCommand('bindings', ['fixture'], options(extra)).catch(
        (caught: unknown) => caught
      );
      expect(error).toBeInstanceOf(FileStoreUnsupportedError);
      return (error as Error).message;
    };
    try {
      await refusal({});
      // The preview refuses as the apply does, with the same message.
      expect(await refusal({ apply: true, dryRun: true })).toBe(await refusal({ apply: true }));
    } finally {
      if (databaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = databaseUrl;
    }
    expect(existsSync(out)).toBe(false);
    expect(await readdir(join(root, 'home'))).toEqual(['config.yaml']);
  });
});

describe('archon pack bindings --apply', () => {
  const triggers = () => join(root, 'home', 'triggers');
  const registered = async () => (await readdir(triggers())).sort();
  // A file an operator placed by hand: no `pack`, so no apply may touch it.
  const handWritten = async (name: string) => {
    await mkdir(triggers(), { recursive: true });
    await writeFile(join(triggers(), name), '{"hand":true}\n');
  };

  it("registers the pack's set, then after the pack drops a binding removes only its files, keeping a hand-written one", async () => {
    await asKnownUser();
    await writePack(RUN_ENDED_DECLARATION);
    await handWritten('mine.json');
    await packCommand('bindings', ['fixture'], options({ apply: true }));

    const first = await runEndedIn(triggers());
    expect(first.map(entry => entry.trigger.outcome).sort()).toEqual(['blocked', 'planned']);
    for (const entry of first) {
      const raw = JSON.parse(await readFile(entry.file, 'utf8')) as { pack: unknown };
      expect(raw.pack).toEqual({
        key: 'fixture',
        repository: 'git.example.com/acme/widgets',
        binding: 'build',
        digest: expect.any(String),
      });
    }
    const blocked = first.find(entry => entry.trigger.outcome === 'blocked');

    // The pack update drops the `blocked` outcome; one command brings the directory in step.
    await writePack(RUN_ENDED_DECLARATION.replace('[planned, blocked]', '[planned]'));
    await packCommand('bindings', ['fixture'], options({ apply: true }));
    const after = await runEndedIn(triggers());
    expect(after.map(entry => entry.trigger.outcome)).toEqual(['planned']);
    expect(await registered()).toEqual(
      ['mine.json', basename(after[0]?.file ?? '')].sort((a, b) => a.localeCompare(b))
    );
    expect(existsSync(blocked?.file ?? '')).toBe(false);
    const printed = logSpy.mock.calls.flat().join('\n');
    expect(printed).toContain(`  remove    ${basename(blocked?.file ?? '')}`);
    expect(printed).toContain(
      '0 to add, 0 to replace, 0 to take over, 0 to rewrite, 1 to remove, 0 edited and kept, 1 unchanged.'
    );
  });

  it('registers every fire-only binding, and one takes orders only while it declares them', async () => {
    await asKnownUser();
    const order = `    item: { field: ref }
    order:
      kind: issue
      item: { field: subject.number, prefix: ticket- }
      inputs: { link: { event: subject.url } }
`;
    const pack = (extra: string) => `bindings:
  drain:
    workflow: fixture-sweep
    resource: drain
    overlap: queue
  intake:
    workflow: fixture-sweep
    resource: intake
    overlap: queue
${extra}`;
    const apply = async (extra: string) => {
      await writePack(pack(extra));
      await packCommand('bindings', ['fixture'], options({ apply: true }));
      return existsSync(triggers()) ? registered() : [];
    };
    const orders = async () => (await readOrderBindings(triggers())).bindings;
    // Registered, so `event list` can show the command that fires each.
    const files = await apply('');
    expect(files).toHaveLength(2);
    expect(await orders()).toEqual([]);
    expect(await apply(order)).toEqual(files);
    const file = files.find(name => name.includes('-intake-'));
    expect(await orders()).toMatchObject([
      {
        file: join(triggers(), file ?? ''),
        config: {
          order: { kind: 'issue', accepts: [] },
          pack: { repository: 'git.example.com/acme/widgets', binding: 'intake' },
        },
      },
    ]);
    expect(logSpy.mock.calls.flat().join('\n')).toContain('archon item order --url <url>');
    expect(await apply('')).toEqual(files);
    expect(await orders()).toEqual([]);
  });

  it('records the host of a file it removes when no earlier command had', async () => {
    await asKnownUser();
    const triggerHost = join(root, 'home', 'trigger-host.json');
    await writePack(RUN_ENDED_DECLARATION);
    await packCommand('bindings', ['fixture'], options({ apply: true, host: 'elsewhere' }));
    expect(await registered()).toHaveLength(2);
    // As an Archon from before the hosts were kept left it.
    await writeFile(triggerHost, JSON.stringify({ hostId: 'machine', adoptedHostIds: [] }));

    await writePack('bindings: {}\n');
    await packCommand('bindings', ['fixture'], options({ apply: true, host: 'elsewhere' }));
    expect(await registered()).toEqual([]);
    expect(JSON.parse(await readFile(triggerHost, 'utf8'))).toMatchObject({
      fileHostIds: ['elsewhere'],
    });
  });

  it.each([
    ['has a remote for each', true],
    ['has no remotes that can be read', false],
  ])(
    'leaves another repository of the same pack alone when the checkout %s',
    async (_case, readable) => {
      await asKnownUser();
      await writePack(RUN_ENDED_DECLARATION);
      if (readable) {
        git(root, 'init', '-q', cwd);
        git(cwd, 'remote', 'add', 'origin', 'https://git.example.com/acme/widgets');
        git(cwd, 'remote', 'add', 'upstream', 'https://git.example.com/acme/other');
      }
      await packCommand(
        'bindings',
        ['fixture'],
        options({ apply: true, repo: 'git.example.com/acme/other' })
      );
      const other = await registered();
      await packCommand('bindings', ['fixture'], options({ apply: true }));
      const both = await registered();
      expect(both).toHaveLength(4);
      for (const name of other) expect(both).toContain(name);
    }
  );

  it('refuses a hand-written file at a path it writes, writing nothing, and takes it over with --force', async () => {
    await asKnownUser();
    await writePack(RUN_ENDED_DECLARATION);
    await packCommand('bindings', ['fixture'], options({ apply: true, dryRun: true }));
    expect(existsSync(triggers())).toBe(false);
    expect(existsSync(out)).toBe(false);
    const planned = logSpy.mock.calls.flat().join('\n');
    expect(planned).toContain('Dry run:');
    expect(planned).toContain('2 to add,');
    const target = /add {7}(\S+\.json)/.exec(planned)?.[1] ?? '';

    await handWritten(target);
    await expect(packCommand('bindings', ['fixture'], options({ apply: true }))).rejects.toThrow(
      'has no pack provenance'
    );
    expect(await registered()).toEqual([target]);
    expect(existsSync(out)).toBe(false);

    await packCommand('bindings', ['fixture'], options({ apply: true, force: true }));
    expect((await runEndedIn(triggers())).map(entry => basename(entry.file))).toContain(target);
  });

  it('rewrites run-ended and asks-settled trigger files from before pack without --force', async () => {
    await asKnownUser();
    const declaration = `${RUN_ENDED_DECLARATION}${ASKS_SETTLED_DECLARATION.replace('bindings:\n', '')}`;
    await writePack(declaration);
    await packCommand('bindings', ['fixture'], options({ apply: true }));
    const triggerDir = triggers();
    const names = (await readdir(triggerDir)).sort();
    expect((await readdir(out)).sort()).toEqual(names);
    const stripPack = async (dir: string) => {
      for (const name of names) {
        const file = join(dir, name);
        const { pack: _pack, ...document } = JSON.parse(await readFile(file, 'utf8')) as Record<
          string,
          unknown
        >;
        await writeFile(file, fileText(document));
      }
    };
    await stripPack(triggerDir);
    await stripPack(out);
    const hasLine = (printed: string, text: string) =>
      printed.split('\n').some(entry => entry.trim().replace(/ +/g, ' ') === text);

    logSpy.mockClear();
    await packCommand('bindings', ['fixture'], options({ apply: true, dryRun: true }));
    const preview = logSpy.mock.calls.flat().join('\n');
    for (const name of names) {
      expect(hasLine(preview, `rewrite ${name} (same binding)`)).toBe(true);
      expect(hasLine(preview, `rewrite (out) ${name} (same binding)`)).toBe(true);
      expect(JSON.parse(await readFile(join(triggerDir, name), 'utf8'))).not.toHaveProperty('pack');
      expect(JSON.parse(await readFile(join(out, name), 'utf8'))).not.toHaveProperty('pack');
    }

    await packCommand('bindings', ['fixture'], options({ apply: true }));
    for (const dir of [triggerDir, out]) {
      for (const name of names) {
        const written = JSON.parse(await readFile(join(dir, name), 'utf8')) as {
          pack: { key: string; repository: string };
        };
        expect(written.pack).toMatchObject({
          key: 'fixture',
          repository: 'git.example.com/acme/widgets',
        });
      }
    }
    expect((await readOnBindings(triggerDir)).bindings).toHaveLength(names.length);

    logSpy.mockClear();
    await packCommand('bindings', ['fixture'], options({ apply: true }));
    expect(logSpy.mock.calls.flat().join('\n')).toContain('0 to rewrite');
  });

  it('refuses a trigger file from before pack that differs, naming the differing fields', async () => {
    await asKnownUser();
    await writePack(RUN_ENDED_DECLARATION);
    await packCommand('bindings', ['fixture'], options({ apply: true }));
    const triggerDir = triggers();
    const names = (await readdir(triggerDir)).sort();
    const edited = names[0] ?? '';
    const unchanged = names[1] ?? '';
    for (const dir of [triggerDir, out]) {
      for (const name of names) {
        const file = join(dir, name);
        const { pack: _pack, ...document } = JSON.parse(await readFile(file, 'utf8')) as Record<
          string,
          unknown
        >;
        if (name === edited) {
          const on = document.on as { runEnded: { inputs?: Record<string, unknown> } };
          delete on.runEnded.inputs?.issue;
        }
        await writeFile(file, fileText(document));
      }
    }
    const hasLine = (message: string, text: string) =>
      message.split('\n').some(entry => entry.trim().replace(/ +/g, ' ') === text);
    const attempt = (dryRun: boolean) =>
      packCommand('bindings', ['fixture'], options({ apply: true, dryRun })).then(
        () => '',
        (error: unknown) => (error as Error).message
      );
    for (const dryRun of [true, false]) {
      const message = await attempt(dryRun);
      expect(message).toContain(edited);
      expect(message).toContain('on.runEnded.inputs.issue');
      expect(hasLine(message, `rewrite ${unchanged} (same binding)`)).toBe(true);
      expect(hasLine(message, `rewrite (out) ${unchanged} (same binding)`)).toBe(true);
      expect(JSON.parse(await readFile(join(triggerDir, edited), 'utf8'))).not.toHaveProperty(
        'pack'
      );
      expect(JSON.parse(await readFile(join(out, edited), 'utf8'))).not.toHaveProperty('pack');
    }

    await packCommand('bindings', ['fixture'], options({ apply: true, force: true }));
    expect(JSON.parse(await readFile(join(triggerDir, edited), 'utf8'))).toHaveProperty('pack');
    expect(JSON.parse(await readFile(join(out, edited), 'utf8'))).toHaveProperty('pack');
  });

  it.each([
    [
      'fire-only',
      `bindings:
  drain:
    workflow: fixture-sweep
    resource: drain
    overlap: queue
`,
    ],
    ['event', DECLARATION.replace(/  sweep:[\s\S]*?  opened:/, '  opened:')],
  ])('refuses an unknown run-as user before writing %s bindings', async (_kind, declaration) => {
    await writePack(declaration);
    const target = options({ apply: true, repo: 'github.com/acme/widgets' });
    await packCommand('bindings', ['fixture'], { ...target, dryRun: true });
    await expect(packCommand('bindings', ['fixture'], target)).rejects.toThrow(
      /unknown run-as user .* Fix: pass --run-as <user-id>/
    );
    expect(existsSync(out)).toBe(false);
    expect(existsSync(triggers())).toBe(false);
    expect(existsSync(join(root, 'home', 'events', 'bindings'))).toBe(false);
  });

  it('previews run-ended files without opening the install database', async () => {
    await writePack(RUN_ENDED_DECLARATION);
    await packCommand('bindings', ['fixture'], options({ apply: true, dryRun: true }));
    expect(await readdir(join(root, 'home')).catch(() => [])).not.toContain('archon.db');
    expect(logSpy.mock.calls.flat().join('\n')).toContain(
      'run-ended and asks-settled checks skipped'
    );
  });

  it('names the checks a dry run skipped in --json, and none for an apply', async () => {
    await asKnownUser();
    await writePack(RUN_ENDED_DECLARATION);
    const run = (extra: Partial<PackBindingsOptions>) => () =>
      packCommand('bindings', ['fixture'], options({ apply: true, json: true, ...extra }));
    expect((await appliedOf(run({ dryRun: true }))).unchecked).toEqual(['runAsUser', 'runChecks']);
    expect((await appliedOf(run({}))).unchecked).toEqual([]);
  });

  it.each([
    ['--only', { only: 'build' }, 'cannot take --only'],
    ['--dry-run without --apply', { apply: false, dryRun: true }, 'pass it with --apply'],
  ] as const)('refuses %s', async (_case, extra, reason) => {
    await writePack(RUN_ENDED_DECLARATION);
    await expect(
      packCommand('bindings', ['fixture'], options({ apply: true, ...extra }))
    ).rejects.toThrow(reason);
    expect(existsSync(out)).toBe(false);
  });
});

describe('archon pack bindings --apply: --out, timers and event bindings', () => {
  // Two timers, a fire-only binding and an event binding; the update keeps `sweep` alone at
  // twice the interval.
  const PACK = `bindings:
  sweep:
    workflow: fixture-sweep
    resource: sweep
    overlap: skip
    schedule: { interval_seconds: 300 }
  nightly:
    workflow: fixture-sweep
    resource: nightly
    overlap: skip
    schedule: { interval_seconds: 600 }
  follow-up:
    workflow: fixture-sweep
    resource: follow-up
    overlap: queue
  opened:
    workflow: fixture-sweep
    resource: opened
    overlap: queue
    event:
      kind: issue.lifecycle
      actions: [opened]
`;
  const UPDATED = `bindings:
  sweep:
    workflow: fixture-sweep
    resource: sweep
    overlap: skip
    schedule: { interval_seconds: 600 }
`;
  const originalSources = process.env.ARCHON_WEBHOOK_SOURCES;
  afterEach(() => {
    if (originalSources === undefined) delete process.env.ARCHON_WEBHOOK_SOURCES;
    else process.env.ARCHON_WEBHOOK_SOURCES = originalSources;
  });

  /**
   * The host's scheduler, writing its job files in the scratch tree, its commands recorded,
   * not run. A job is validated by its scheduler's path rules, so the scheduler must be one
   * whose rules accept the host paths a job here carries (the CLI program, the checkout,
   * ARCHON_HOME): Task Scheduler on Windows, launchd elsewhere. `definitions` is the
   * directory its job files go in; `register` and `unregister` are the verbs its commands
   * start with.
   */
  function scheduler() {
    const calls: string[][] = [];
    const runCommand: RunCommand = async (executable, args) => {
      calls.push([executable, ...args]);
      return '';
    };
    if (process.platform === 'win32') {
      const schedules: NativeScheduleOptions = {
        platform: 'win32',
        windowsUserId: 'me',
        runCommand,
      };
      const definitions = join(process.env.ARCHON_HOME ?? '', 'schedules');
      return { calls, definitions, schedules, register: '/Create', unregister: '/Delete' };
    }
    const definitions = join(root, 'LaunchAgents');
    const schedules: NativeScheduleOptions = {
      platform: 'darwin',
      uid: 501,
      launchAgentsDirectory: definitions,
      runCommand,
    };
    return { calls, definitions, schedules, register: 'bootstrap', unregister: 'bootout' };
  }

  /** `pack bindings fixture --apply` for github.com/acme/widgets as a user the install knows. */
  async function apply(
    schedules: NativeScheduleOptions,
    extra: Partial<PackBindingsOptions> = {}
  ): Promise<void> {
    const user = await findOrCreateUserByPlatformIdentity('cli', 'pack-operator', 'pack-operator');
    await packCommand(
      'bindings',
      ['fixture'],
      options({ repo: 'github.com/acme/widgets', runAs: user?.id ?? '', apply: true, ...extra }),
      schedules
    );
  }

  /**
   * Every file under `dir`, by name, with its bytes: what a dry run must leave as it was.
   * Bytes, not text: Task Scheduler's definition is UTF-16.
   */
  async function tree(dir: string): Promise<Record<string, Buffer>> {
    if (!existsSync(dir)) return {};
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    const names = entries
      .filter(entry => entry.isFile())
      .map(entry => relative(dir, join(entry.parentPath, entry.name)))
      .sort();
    return Object.fromEntries(
      await Promise.all(names.map(async name => [name, await readFile(join(dir, name))]))
    );
  }

  /** The config file each installed timer job of the scratch home fires. */
  async function firedFiles(schedules: NativeScheduleOptions): Promise<string[]> {
    return (await listNativeSchedules(process.env.ARCHON_HOME ?? '', schedules))
      .flatMap(job =>
        'programArguments' in job ? [timerConfigPath(job.programArguments) ?? ''] : []
      )
      .sort();
  }

  /** The installed job that fires `file`. */
  async function jobFiring(schedules: NativeScheduleOptions, file: string) {
    return (await listNativeSchedules(process.env.ARCHON_HOME ?? '', schedules)).find(
      job => 'programArguments' in job && timerConfigPath(job.programArguments) === file
    );
  }

  /** The interval, in seconds, of the job that fires `file`, as its scheduler's files record it. */
  async function intervalFiring(
    schedules: NativeScheduleOptions,
    file: string
  ): Promise<number | undefined> {
    const job = await jobFiring(schedules, file);
    return job && 'archonHome' in job
      ? installedScheduleInterval(
          { id: scheduleId(job.label), archonHome: job.archonHome },
          schedules
        )
      : undefined;
  }

  /** The bytes of each file in `definitions` of the job that fires `file`, by name. */
  async function jobFilesFiring(
    schedules: NativeScheduleOptions,
    definitions: string,
    file: string
  ): Promise<Record<string, Buffer>> {
    const label = (await jobFiring(schedules, file))?.label;
    return Object.fromEntries(
      Object.entries(await tree(definitions)).filter(
        ([name]) => name.slice(0, name.lastIndexOf('.')) === label
      )
    );
  }

  /**
   * A copy of the timer file `from` at `to`, under binding id `id` when given, installed as
   * its own job; `pack` replaces its provenance, and null drops it, as a hand-written file
   * has none.
   */
  async function installCopy(
    schedules: NativeScheduleOptions,
    from: string,
    to: string,
    id?: string,
    pack?: Record<string, unknown> | null
  ): Promise<void> {
    const { pack: own, ...document } = JSON.parse(await readFile(from, 'utf8')) as {
      pack: Record<string, unknown>;
      sourceInstanceId: string;
      binding: Record<string, unknown>;
    };
    const copy = {
      ...document,
      sourceInstanceId: id ?? document.sourceInstanceId,
      binding: { ...document.binding, bindingId: id ?? document.binding.bindingId },
      ...(pack === null ? {} : { pack: pack ?? own }),
    };
    await mkdir(dirname(to), { recursive: true });
    await writeFile(to, JSON.stringify(copy));
    await installTimer({
      config: triggerConfigSchema.parse(copy),
      configPath: to,
      schedules,
      assertKnownRunAsUser: async () => {},
    });
  }

  /** Whether `printed` has the plan line `<verb> <subject>`, whatever its padding. */
  function hasLine(printed: string, line: string): boolean {
    return printed.split('\n').some(entry => entry.trim().replace(/ +/g, ' ') === line);
  }

  it('unschedules and removes a dropped timer, reschedules a changed one and removes a dropped event binding, leaving hand-written ones', async () => {
    const { calls, definitions, schedules, unregister } = scheduler();
    await writePack(PACK);
    await apply(schedules, { schedule: true });
    const sweep = join(out, await fileFor('sweep'));
    const nightly = join(out, await fileFor('nightly'));
    const followUp = join(out, await fileFor('follow-up'));
    const opened = join(out, await fileFor('opened'));
    expect(await firedFiles(schedules)).toEqual([nightly, sweep].sort());

    // A timer and a file in --out the operator wrote by hand: no provenance.
    const handConfig = join(root, 'hand.json');
    await installCopy(schedules, sweep, handConfig, 'hand', null);
    await writeFile(join(out, 'mine.json'), '{"hand":true}\n');
    const openedId = basename(opened, '.json');
    const events = await tree(getEventsPath());
    expect(Object.keys(events)).toEqual([
      join('bindings', `${openedId}.json`),
      join('sources', 'github.json'),
    ]);

    await writePack(UPDATED);
    const before = { out: await tree(out), definitions: await tree(definitions) };
    const handJob = await jobFilesFiring(schedules, definitions, handConfig);
    expect(Object.keys(handJob)).not.toEqual([]);
    const callsBefore = calls.length;
    logSpy.mockClear();
    await apply(schedules, { dryRun: true });
    expect(calls.length).toBe(callsBefore);
    expect({ out: await tree(out), definitions: await tree(definitions) }).toEqual(before);
    const planned = logSpy.mock.calls.flat().join('\n');
    expect(planned).toContain(`(${nightly})`);
    expect(planned).toContain(`unschedule ${definitions}`);
    expect(planned).toContain(`reschedule ${sweep} (interval 300s -> 600s)`);
    expect(hasLine(planned, `replace (out) ${basename(sweep)}`)).toBe(true);
    for (const dropped of [nightly, followUp, opened])
      expect(hasLine(planned, `remove (out) ${basename(dropped)}`)).toBe(true);
    expect(hasLine(planned, `remove (events) ${openedId}`)).toBe(true);
    expect(await tree(getEventsPath())).toEqual(events);
    expect(planned).toContain('run-as user not checked');
    expect(
      (await appliedOf(() => apply(schedules, { dryRun: true, json: true }))).unchecked
    ).toEqual(['runAsUser']);

    // The job is taken off the scheduler while its file is still there.
    const nightlyLabel = (await jobFiring(schedules, nightly))?.label ?? '';
    expect(nightlyLabel).not.toBe('');
    const nightlyBootedOut: boolean[] = [];
    const recording = schedules.runCommand;
    schedules.runCommand = async (executable, args) => {
      if (args[0] === unregister && args.some(arg => arg.includes(nightlyLabel)))
        nightlyBootedOut.push(existsSync(nightly));
      return (await recording?.(executable, args)) ?? '';
    };
    const applied = await appliedOf(() => apply(schedules, { json: true }));

    expect(nightlyBootedOut).toEqual([true]);
    for (const dropped of [nightly, followUp, opened]) expect(existsSync(dropped)).toBe(false);
    // What `trigger check` reads for timers: no job fires the dropped binding's file.
    expect(await firedFiles(schedules)).toEqual([handConfig, sweep].sort());
    expect(await intervalFiring(schedules, sweep)).toBe(600);
    expect(await jobFilesFiring(schedules, definitions, handConfig)).toEqual(handJob);
    expect(await readFile(join(out, 'mine.json'), 'utf8')).toBe('{"hand":true}\n');
    expect(Object.keys(await tree(getEventsPath()))).toEqual([join('sources', 'github.json')]);
    expect(applied.out.removed.sort()).toEqual(
      [nightly, followUp, opened].map(file => basename(file)).sort()
    );
    expect(applied.timers).toEqual({
      unscheduled: [nightly],
      rescheduled: [sweep],
      scheduled: [],
      notScheduled: [],
      left: [],
    });
    expect(applied.events.removed).toEqual([openedId]);
  });

  it("touches no file or timer of another pack or repository, and finds this pack's timer by the job, whatever its file is named", async () => {
    const { definitions, schedules } = scheduler();
    await writePack(PACK);
    await apply(schedules, { schedule: true });
    const nightly = join(out, await fileFor('nightly'));
    const { pack } = JSON.parse(await readFile(nightly, 'utf8')) as {
      pack: Record<string, unknown>;
    };
    const renamed = join(root, 'elsewhere', 'renamed.json');
    const foreign = join(out, 'foreign.json');
    const otherRepo = join(out, 'other-repo.json');
    await installCopy(schedules, nightly, renamed, 'renamed');
    await installCopy(schedules, nightly, foreign, 'foreign', { ...pack, key: 'other' });
    await installCopy(schedules, nightly, otherRepo, 'other-repo', {
      ...pack,
      repository: 'github.com/acme/other',
    });
    const before = {
      foreign: await readFile(foreign, 'utf8'),
      other: await readFile(otherRepo, 'utf8'),
    };
    const jobs = {
      foreign: await jobFilesFiring(schedules, definitions, foreign),
      other: await jobFilesFiring(schedules, definitions, otherRepo),
    };
    expect(Object.keys(jobs.foreign)).not.toEqual([]);
    expect(Object.keys(jobs.other)).not.toEqual([]);

    await writePack(UPDATED);
    await apply(schedules);

    expect(await firedFiles(schedules)).toEqual(
      [foreign, otherRepo, join(out, await fileFor('sweep'))].sort()
    );
    expect(await readFile(foreign, 'utf8')).toBe(before.foreign);
    expect(await readFile(otherRepo, 'utf8')).toBe(before.other);
    expect(await jobFilesFiring(schedules, definitions, foreign)).toEqual(jobs.foreign);
    expect(await jobFilesFiring(schedules, definitions, otherRepo)).toEqual(jobs.other);
  });

  it('keeps a timer file someone edited, with its job at that interval, also when the pack drops it', async () => {
    const { schedules } = scheduler();
    await writePack(UPDATED);
    await apply(schedules, { schedule: true });
    const sweep = join(out, await fileFor('sweep'));
    const edited = (await readFile(sweep, 'utf8')).replace(
      '"intervalSeconds": 600',
      '"intervalSeconds": 1200'
    );
    await writeFile(sweep, edited);

    await writePack(UPDATED.replace('overlap: skip', 'overlap: queue'));
    const kept = await appliedOf(() => apply(schedules, { json: true }));
    expect(kept.out.edited).toMatchObject([{ file: sweep, dropped: false }]);
    expect(await intervalFiring(schedules, sweep)).toBe(1200);

    await writePack('bindings: {}\n');
    const dropped = await appliedOf(() => apply(schedules, { json: true }));
    expect(dropped.out.edited).toMatchObject([{ file: sweep, dropped: true }]);
    expect(await firedFiles(schedules)).toEqual([sweep]);
    expect(await readFile(sweep, 'utf8')).toBe(edited);

    await writePack(UPDATED);
    // The key is part of the match: a random id or digest above it can hold 1200 too.
    await writeFile(sweep, edited.replace('"intervalSeconds": 1200', '"intervalSeconds": "often"'));
    await expect(apply(schedules)).rejects.toThrow('does not read as a timer');
  });

  describe('a pack that moves its bindings between timers and clock rules', () => {
    const CLOCKS = PACK.replaceAll(/schedule: \{.*\}/g, 'clock: { at: "08:00", days: daily }');
    const clockFiles = async () =>
      (await readWatchedBindings(join(root, 'home', 'triggers'))).clock.map(({ file }) => file);
    /** Raises the capacity in a file of the pack's, as an operator might by hand. */
    const edit = async (file: string) => {
      const document = JSON.parse(await readFile(file, 'utf8')) as { binding: object };
      const binding = { ...document.binding, capacity: 3 };
      await writeFile(file, fileText({ ...document, binding }));
    };
    /** An apply and its dry run are refused, name `commands`, and change nothing. */
    const refused = async (schedules: NativeScheduleOptions, commands: string[]) => {
      const before = [await clockFiles(), await firedFiles(schedules)];
      for (const dryRun of [true, false]) {
        const refusal = await apply(schedules, { dryRun, schedule: true }).catch(String);
        for (const command of [...commands, '--only sweep --force'])
          expect(refusal).toContain(command);
      }
      expect([await clockFiles(), await firedFiles(schedules)]).toEqual(before);
    };
    /** The step that writes the pack's own file over the edited one. */
    const rewrite = (schedules: NativeScheduleOptions) =>
      apply(schedules, { apply: false, only: 'sweep', force: true });

    it.each([
      ['whose job is installed', true],
      ['that was never installed', false],
    ])(
      'refuses an edited timer %s, and the steps it prints leave only the clock rules',
      async (_case, schedule) => {
        const { schedules } = scheduler();
        await writePack(PACK);
        await apply(schedules, { schedule });
        await edit(join(out, await fileFor('sweep')));
        await writePack(CLOCKS);
        await refused(schedules, []);

        await rewrite(schedules);
        await apply(schedules);
        expect([(await clockFiles()).length, await firedFiles(schedules)]).toEqual([2, []]);
      }
    );

    it('refuses an edited clock rule, and the steps it prints leave only the timers', async () => {
      const { schedules } = scheduler();
      await writePack(CLOCKS);
      await apply(schedules);
      const sweep = join(out, await fileFor('sweep'));
      const id = basename(sweep, '.json');
      await edit(join(root, 'home', 'triggers', basename(sweep)));
      await writePack(PACK);
      const commands = [
        `trigger remove ${id}`,
        `trigger schedule install --config ${shellWord(sweep)}`,
      ];
      await refused(schedules, commands);

      expect((await captureCli(['trigger', 'remove', id, '--cwd', cwd])).status).toBe(0);
      await rewrite(schedules);
      await scheduleTimer({
        operation: 'install',
        config: triggerConfigSchema.parse(JSON.parse(await readFile(sweep, 'utf8'))),
        configPath: sweep,
        schedules,
        assertKnownRunAsUser: async () => {},
      });
      await apply(schedules, { schedule: true });
      const nightly = join(out, await fileFor('nightly'));
      expect([await clockFiles(), await firedFiles(schedules)]).toEqual([[], [nightly, sweep]]);
    });
  });

  it('leaves the schedule of a kept timer whose file changed at the same interval', async () => {
    const { calls, schedules } = scheduler();
    await writePack(UPDATED);
    await apply(schedules, { schedule: true });
    const sweep = join(out, await fileFor('sweep'));
    const callsBefore = calls.length;

    await writePack(UPDATED.replace('overlap: skip', 'overlap: queue'));
    await apply(schedules);
    expect(calls.slice(callsBefore)).toEqual([]);
    expect(await readFile(sweep, 'utf8')).toContain('"overlap": "queue"');
    expect(await firedFiles(schedules)).toEqual([sweep]);
  });

  it('reschedules by the interval the installed job records, after --force rewrote the file', async () => {
    const { schedules } = scheduler();
    await writePack(PACK.replace(/ {2}nightly:[\s\S]*$/, ''));
    await apply(schedules, { schedule: true });
    const sweep = join(out, await fileFor('sweep'));

    await writePack(UPDATED);
    await packCommand(
      'bindings',
      ['fixture'],
      options({ repo: 'github.com/acme/widgets', force: true }),
      schedules
    );
    expect(await intervalFiring(schedules, sweep)).toBe(300);
    await apply(schedules);
    expect(await intervalFiring(schedules, sweep)).toBe(600);
  });

  it('refuses a replacement timer its install would refuse before removing the installed one', async () => {
    const { definitions, schedules } = scheduler();
    await writePack(PACK);
    await apply(schedules, { schedule: true });
    const before = { out: await tree(out), definitions: await tree(definitions) };

    await writePack(UPDATED);
    await expect(
      packCommand(
        'bindings',
        ['fixture'],
        options({ repo: 'github.com/acme/widgets', runAs: 'nobody', apply: true }),
        schedules
      )
    ).rejects.toThrow('unknown run-as user');
    expect({ out: await tree(out), definitions: await tree(definitions) }).toEqual(before);
  });

  it('retires every timer and file of a pack that now declares no bindings', async () => {
    const { schedules } = scheduler();
    await writePack(PACK);
    await apply(schedules, { schedule: true });

    await writePack('bindings: {}\n');
    await apply(schedules);
    expect(await firedFiles(schedules)).toEqual([]);
    expect(await readdir(out)).toEqual([]);
  });

  it('removes an event binding the update turned into a timer under the same id', async () => {
    const { schedules } = scheduler();
    await writePack(PACK);
    await apply(schedules);
    const opened = join(out, await fileFor('opened'));
    const openedId = basename(opened, '.json');

    await writePack(
      PACK.replace(
        /event:\n {6}kind: issue.lifecycle\n {6}actions: \[opened\]\n/,
        'schedule: { interval_seconds: 300 }\n'
      )
    );
    const applied = await appliedOf(() => apply(schedules, { json: true }));
    expect(applied.events.removed).toEqual([openedId]);
    expect(Object.keys(await tree(getEventsPath()))).toEqual([join('sources', 'github.json')]);
  });

  it('refuses a hand-written file at a path it writes in --out, and takes it over with --force', async () => {
    const { schedules } = scheduler();
    await writePack(UPDATED);
    await apply(schedules);
    const sweep = join(out, await fileFor('sweep'));
    await writeFile(sweep, '{"hand":true}\n');

    await expect(apply(schedules)).rejects.toThrow(`${sweep} has no pack provenance`);
    expect(await readFile(sweep, 'utf8')).toBe('{"hand":true}\n');
    await apply(schedules, { force: true });
    expect(await readFile(sweep, 'utf8')).toContain('"pack"');
  });

  it('previews a timer --schedule would install, and installs, writes and opens nothing', async () => {
    const { calls, definitions, schedules } = scheduler();
    await writePack(UPDATED);
    const github = { repo: 'github.com/acme/widgets', apply: true, dryRun: true };
    await packCommand('bindings', ['fixture'], options({ ...github, schedule: true }), schedules);
    expect(calls).toEqual([]);
    expect(existsSync(definitions)).toBe(false);
    expect(existsSync(out)).toBe(false);
    // The run-as user is not looked up, so no database is created.
    expect(await readdir(join(root, 'home')).catch(() => [])).not.toContain('archon.db');
    const printed = logSpy.mock.calls.flat().join('\n');
    expect(printed).toMatch(/^ {2}schedule .*-sweep-\w+\.json$/m);
    expect(printed).toContain('run-as user not checked');
    // Choosing a default user can create it, so a dry run asks for --run-as.
    await expect(
      packCommand('bindings', ['fixture'], options({ ...github, runAs: undefined }), schedules)
    ).rejects.toThrow('Pass --run-as <user-id>');
  });

  it('installs a new timer only when the command line opts in with --schedule, and never in a dry run', async () => {
    const { calls, definitions, schedules, register } = scheduler();
    await writePack(UPDATED);
    const user = await findOrCreateUserByPlatformIdentity('cli', 'pack-operator', 'pack-operator');
    const run = async (...flags: string[]) => {
      const { values, positionals } = parseArgs({
        args: [
          'pack',
          'bindings',
          'fixture',
          ...['--repo', 'github.com/acme/widgets', '--host', 'host-1'],
          ...['--run-as', user?.id ?? '', '--cwd', cwd, '--out', out, '--apply', ...flags],
        ],
        options: cliArgOptions,
        allowPositionals: true,
        strict: true,
      });
      await runPack(
        {
          values,
          positionals,
          command: 'pack',
          subcommand: 'bindings',
          cwd,
          effectiveCwd: cwd,
          json: false,
          inheritedEnv: process.env,
          forgeTrustedEnv: process.env,
          caller: OPERATOR_CALLER,
        },
        schedules
      );
    };
    // A preview registers nothing and writes nothing, even with the opt-in.
    await run('--schedule', '--dry-run');
    expect(calls).toEqual([]);
    expect(existsSync(definitions)).toBe(false);
    expect(existsSync(out)).toBe(false);
    await run();
    expect(calls).toEqual([]);
    expect(existsSync(definitions)).toBe(false);
    await run('--schedule');
    expect(calls.some(call => call[1] === register)).toBe(true);
    expect(await firedFiles(schedules)).toEqual([join(out, await fileFor('sweep'))]);
  });

  it('keeps the old job listed when installing its replacement fails, so the same apply again replaces it', async () => {
    const { schedules, register } = scheduler();
    await writePack(UPDATED.replace('interval_seconds: 600', 'interval_seconds: 300'));
    await apply(schedules, { schedule: true });
    const sweep = join(out, await fileFor('sweep'));

    await writePack(UPDATED);
    const recording = schedules.runCommand;
    schedules.runCommand = async (executable, args) => {
      if (args[0] === register) throw new Error(`${executable} ${register} failed`);
      return (await recording?.(executable, args)) ?? '';
    };
    await expect(apply(schedules)).rejects.toThrow('running the same command again replaces it');
    expect(await intervalFiring(schedules, sweep)).toBe(300);

    schedules.runCommand = recording;
    await apply(schedules);
    expect(await intervalFiring(schedules, sweep)).toBe(600);
  });

  it('keeps the labellers a label binding was written with when an apply fails before registering it', async () => {
    const { schedules, register } = scheduler();
    await writePack(`${UPDATED}  intake:
    workflow: fixture-sweep
    resource: intake
    overlap: queue
    event: { kind: label.changed, actions: [added] }
`);
    const written = { repo: 'github.com/acme/widgets', labellers: 'Wirasm' };
    await packCommand('bindings', ['fixture'], options(written), schedules);
    const recording = schedules.runCommand;
    schedules.runCommand = async (_executable, args) => {
      if (args[0] === register) throw new Error('no scheduler here');
      return '';
    };
    await expect(apply(schedules, { schedule: true })).rejects.toThrow('no scheduler here');

    schedules.runCommand = recording;
    const { events } = await appliedOf(() => apply(schedules, { json: true }));
    expect(events).toMatchObject({ added: [expect.any(String)], open: [] });
    const file = join(getEventsPath(), 'bindings', await fileFor('intake'));
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({
      settings: { labellers: ['Wirasm'] },
    });
    expect(await readJson(await fileFor('intake'))).not.toHaveProperty('settings');
  });

  it("moves a kept timer's job that fires another file of its binding onto the binding's own file", async () => {
    const { schedules } = scheduler();
    await writePack(UPDATED);
    await apply(schedules);
    const sweep = join(out, await fileFor('sweep'));
    const local = join(out, 'sweep-local.json');
    await installCopy(schedules, sweep, local);

    await writePack(UPDATED.replace('overlap: skip', 'overlap: queue'));
    await apply(schedules);
    expect(await firedFiles(schedules)).toEqual([sweep]);
    expect(existsSync(local)).toBe(false);
  });

  describe('event files the pack wrote before they carried pack', () => {
    const EVENTS = `bindings:
  opened:
    workflow: fixture-sweep
    resource: opened
    overlap: queue
    event:
      kind: issue.lifecycle
      actions: [opened]
  closed:
    workflow: fixture-sweep
    resource: closed
    overlap: queue
    event:
      kind: issue.lifecycle
      actions: [closed]
`;

    /**
     * Applies the pack, then turns each event file in --out into what the writer before
     * #7397 wrote there: the plugin binding alone, without the version, pack and binding
     * envelope. Returns the files by binding id.
     */
    async function oldFormat(schedules: NativeScheduleOptions): Promise<Record<string, string>> {
      await writePack(EVENTS);
      await apply(schedules);
      const files: Record<string, string> = {};
      for (const id of ['opened', 'closed']) {
        const file = join(out, await fileFor(id));
        const { binding } = JSON.parse(await readFile(file, 'utf8')) as { binding: unknown };
        await writeFile(file, fileText(binding));
        files[id] = file;
      }
      return files;
    }

    it('rewrites them in the current format without --force, keeping their binding, and a dry run lists them and writes nothing', async () => {
      const { schedules } = scheduler();
      const files = await oldFormat(schedules);
      const names = Object.values(files)
        .map(file => basename(file))
        .sort();
      const before = await tree(out);
      const rewritten = (printed: string) =>
        names.every(name => hasLine(printed, `rewrite (out) ${name} (same binding)`));

      logSpy.mockClear();
      await apply(schedules, { dryRun: true });
      expect(rewritten(logSpy.mock.calls.flat().join('\n'))).toBe(true);
      expect(await tree(out)).toEqual(before);

      logSpy.mockClear();
      await apply(schedules);
      expect(rewritten(logSpy.mock.calls.flat().join('\n'))).toBe(true);
      for (const [id, file] of Object.entries(files))
        expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
          version: 1,
          pack: {
            key: 'fixture',
            repository: 'github.com/acme/widgets',
            binding: id,
            digest: expect.any(String),
            applied: true,
          },
          binding: JSON.parse(before[basename(file)]?.toString() ?? 'null') as unknown,
        });

      await oldFormat(schedules);
      const applied = await appliedOf(() => apply(schedules, { json: true }));
      expect([...applied.out.rewritten].sort()).toEqual(names);
    });

    it('refuses the apply when one differs from the pack, naming each field and the rewrites it holds back, and writes nothing', async () => {
      const { schedules } = scheduler();
      const files = await oldFormat(schedules);
      const edited = JSON.parse(await readFile(files.opened, 'utf8')) as Record<string, unknown>;
      await writeFile(
        files.opened,
        fileText({
          ...edited,
          resource: 'edited-by-hand',
          selector: { ...(edited.selector as object), added: true },
        })
      );
      const triggers = join(root, 'home', 'triggers');
      const before = { out: await tree(out), triggers: await tree(triggers) };

      for (const dryRun of [true, false]) {
        const message = await apply(schedules, { dryRun }).then(
          () => '',
          (error: unknown) => (error as Error).message
        );
        const refusal = message.split('\n').find(line => line.includes(files.opened)) ?? '';
        expect(refusal).toContain('no pack provenance');
        expect(refusal).toContain('resource');
        expect(refusal).toContain('selector.added');
        expect(hasLine(message, `rewrite (out) ${basename(files.closed)} (same binding)`)).toBe(
          true
        );
        expect(message).not.toMatch(new RegExp(`rewrite .*${basename(files.opened)}`));
        // Its unchanged sibling is not rewritten either.
        expect({ out: await tree(out), triggers: await tree(triggers) }).toEqual(before);
      }
    });
  });

  it('leaves an unchanged file in --out as it is', async () => {
    const { schedules } = scheduler();
    await writePack(UPDATED);
    await apply(schedules);
    const sweep = join(out, await fileFor('sweep'));
    const compact = JSON.stringify(JSON.parse(await readFile(sweep, 'utf8')));
    await writeFile(sweep, compact);

    const applied = await appliedOf(() => apply(schedules, { json: true }));
    expect(applied.out.unchanged).toEqual([basename(sweep)]);
    expect(await readFile(sweep, 'utf8')).toBe(compact);
  });

  describe('a binding the operator removed stays off, whatever its kind', () => {
    /** Run-ended, asks-settled, fire-only and timer bindings, in one version of the pack. */
    const version = (mode: string, outcomes: string, seconds: number, more = '') =>
      `${RUN_ENDED_DECLARATION.replace('[planned, blocked]', outcomes)
        .replace('mode: fast', `mode: ${mode}`)
        .concat(ASKS_SETTLED_DECLARATION.replace('bindings:\n', ''))}  drain:
    workflow: fixture-sweep
    resource: drain-${mode}
    overlap: queue
  sweep:
    workflow: fixture-sweep
    resource: sweep
    overlap: skip
    schedule: { interval_seconds: ${String(seconds)} }
${more}`;
    const ONE = version('fast', '[planned]', 300);
    const GAINED = `  gained:
    workflow: fixture-build
    resource: build
    overlap: queue
    run_ended: { workflow: fixture-plan, outcome: blocked }
    inputs: { plan: { result: /plan }, issue: { input: issue } }
`;
    const idIn = (name: string) => /-widgets-(build-again|[a-z]+)-/.exec(name)?.[1] ?? name;
    const registered = async () =>
      (await readdir(join(root, 'home', 'triggers')).catch(() => [])).map(idIn).sort();
    const applied = (schedules: NativeScheduleOptions, extra: Partial<PackBindingsOptions> = {}) =>
      appliedOf(() => apply(schedules, { json: true, ...extra }));
    /** Runs a printed `archon trigger` command, on the scratch scheduler. */
    const run = async (command: string, schedules: NativeScheduleOptions) => {
      const [, ...words] = (command.match(/'[^']*'|\S+/g) ?? []).map(word =>
        word.replaceAll("'", '')
      );
      const [, action, operation, , file] = words;
      const { status, output } =
        action === 'schedule'
          ? await captureCommand({}, async () =>
              scheduleTimer({
                operation: operation as 'install' | 'remove',
                config: triggerConfigSchema.parse(JSON.parse(await readFile(file ?? '', 'utf8'))),
                configPath: file ?? '',
                schedules,
                assertKnownRunAsUser: async () => {},
              })
            )
          : await captureCli([...words, '--cwd', cwd]);
      if (status !== 0) throw new Error(output);
    };
    /** Turns a registered trigger file off by its binding id, which is its name. */
    const removeTrigger = async (id: string, schedules: NativeScheduleOptions) => {
      for (const name of await readdir(join(root, 'home', 'triggers')))
        if (idIn(name) === id)
          await run(`archon trigger remove ${basename(name, '.json')}`, schedules);
    };
    /** Schedules the timer with the command an apply prints, and unschedules it again. */
    const scheduledByHand = async (schedules: NativeScheduleOptions) => {
      const sweep = join(out, await fileFor('sweep'));
      await run(`archon trigger schedule install --config '${sweep}'`, schedules);
      expect(await firedFiles(schedules)).toEqual([sweep]);
      await run(`archon trigger schedule remove --config '${sweep}'`, schedules);
    };
    /** Applies `ONE`, schedules its timer by hand, then removes `ids` and the timer again. */
    const removing = async (schedules: NativeScheduleOptions, ...ids: string[]) => {
      await writePack(ONE);
      await apply(schedules);
      for (const id of ids) await removeTrigger(id, schedules);
      await scheduledByHand(schedules);
    };
    const leftIn = ({ left, timers }: Awaited<ReturnType<typeof applied>>) =>
      [...left, ...timers.left].map(({ name }) => idIn(name)).sort();

    /** One apply, which a dry run beforehand must plan alike and print with each command. */
    const previewed = async (schedules: NativeScheduleOptions, schedule: boolean) => {
      const planned = await applied(schedules, { schedule, dryRun: true });
      logSpy.mockClear();
      await apply(schedules, { schedule, dryRun: true });
      const printed = logSpy.mock.calls.flat().join('\n');
      const result = await applied(schedules, { schedule });
      expect(planned).toEqual({ ...result, dryRun: true, unchecked: planned.unchecked });
      for (const { name, register } of [...result.left, ...result.timers.left])
        for (const said of [`left out: ${name} `, register]) expect(printed).toContain(said);
      return result;
    };

    it.each([
      ['nothing', ONE, []],
      [
        'an input, an outcome and the interval, and gained a binding',
        version('slow', '[blocked]', 600, GAINED.replace('blocked', 'planned')),
        ['gained'],
      ],
    ] as const)(
      'when the pack changed %s, and the output names each',
      async (_case, next, gained) => {
        const { schedules } = scheduler();
        await removing(schedules, 'build', 'build-again', 'drain');
        await writePack(next);
        const first = await previewed(schedules, false);
        expect(first.added.map(idIn)).toEqual([...gained]);
        expect(first.new.map(idIn)).toEqual([...gained]);
        const second = await previewed(schedules, true);
        expect(second.added).toEqual([]);
        for (const result of [first, second]) {
          expect(leftIn(result)).toEqual(['build', 'build-again', 'drain', 'sweep']);
          expect(result.timers).toMatchObject({ scheduled: [], notScheduled: [] });
        }
        expect(await firedFiles(schedules)).toEqual([]);
        expect(await registered()).toEqual([...gained]);
      }
    );

    it('until its command is run, which brings back that one only', async () => {
      const { schedules } = scheduler();
      await removing(schedules, 'build', 'build-again', 'drain');
      const { left } = await applied(schedules);
      const build = left.find(({ name }) => idIn(name) === 'build');
      await run(build?.register ?? '', schedules);
      await writePack(version('slow', '[planned]', 300));
      expect(leftIn(await applied(schedules, { schedule: true }))).toEqual([
        'build-again',
        'drain',
        'sweep',
      ]);
      const [entry, ...others] = await runEndedIn(join(root, 'home', 'triggers'));
      expect(others).toEqual([]);
      expect(entry?.binding.launch.inputs).toMatchObject({ mode: 'slow' });

      const [timer] = (await applied(schedules)).timers.left;
      await run(timer?.register ?? '', schedules);
      expect(await firedFiles(schedules)).toEqual([timer?.file ?? '']);
      expect(leftIn(await applied(schedules))).toEqual(['build-again', 'drain']);
    });

    it('also when a release that marked no trigger copy applied it, told from what was never applied', async () => {
      const { schedules } = scheduler();
      const OPENED = PACK.slice(PACK.indexOf('  opened:'));
      await writePack(ONE + OPENED);
      await apply(schedules);
      for (const id of ['build', 'drain']) await removeTrigger(id, schedules);
      const live = await tree(join(root, 'home', 'triggers'));
      for (const name of await readdir(out)) {
        const { pack, ...document } = (await readJson(name)) as { pack: { applied?: boolean } };
        const { applied: _applied, ...unmarked } = pack;
        if (name.includes('-opened-')) continue;
        await writeFile(join(out, name), fileText({ ...document, pack: unmarked }));
      }
      await writePack(version('fast', '[planned]', 300, GAINED + OPENED));
      const result = await applied(schedules);
      // A fire-only copy may never have been registered.
      expect(leftIn(result)).toEqual(['build']);
      expect(result.new.map(idIn).sort()).toEqual(['drain', 'gained']);
      expect(await tree(join(root, 'home', 'triggers'))).toMatchObject(live);

      await removeTrigger('drain', schedules);
      expect(leftIn(await applied(schedules))).toEqual(['build', 'drain']);
    });

    it('also when it was added and removed by hand before the first apply, which adds the rest', async () => {
      const { schedules } = scheduler();
      await writePack(ONE);
      await apply(schedules, { apply: false });
      for (const id of ['build-planned', 'drain'])
        await run(`archon trigger add '${join(out, await fileFor(id))}'`, schedules);
      await removeTrigger('build', schedules);
      await scheduledByHand(schedules);
      // Writing the files again keeps the record.
      await apply(schedules, { apply: false, force: true });
      const result = await previewed(schedules, true);
      expect(leftIn(result)).toEqual(['build', 'sweep']);
      expect(result.added.map(idIn)).toEqual(['build-again']);
      expect(result.new).toEqual([]);
      expect(await registered()).toEqual(['build-again', 'drain']);
    });

    it('and what was never offered, or failed to install, is not taken for removed', async () => {
      const { schedules, register } = scheduler();
      await writePack(ONE);
      await apply(schedules, { apply: false });
      const first = await applied(schedules);
      expect(leftIn(first)).toEqual([]);
      expect(await registered()).toEqual(['build', 'build-again', 'drain']);

      const recording = schedules.runCommand;
      schedules.runCommand = async (_executable, args) => {
        if (args[0] === register) throw new Error('no scheduler here');
        return '';
      };
      await expect(apply(schedules, { schedule: true })).rejects.toThrow('no scheduler here');
      schedules.runCommand = recording;
      const again = await applied(schedules, { schedule: true });
      expect(leftIn(again)).toEqual([]);
      expect(again.timers.scheduled).toHaveLength(1);

      // Written before the apply that gains it, it is still new.
      await writePack(version('fast', '[planned]', 300, GAINED));
      await apply(schedules, { apply: false, force: true });
      expect((await applied(schedules)).new.map(idIn)).toEqual(['gained']);
      expect(await applied(schedules)).toMatchObject({
        ...{ added: [], replaced: [], rewritten: [], left: [] },
        out: { added: [], replaced: [], rewritten: [] },
      });
    });

    it('and dropping the edit of its --out copy does not forget the removal', async () => {
      const { schedules } = scheduler();
      await removing(schedules, 'build');
      for (const id of ['build-planned', 'sweep']) {
        const file = await fileFor(id);
        const document = (await readJson(file)) as { binding: object };
        const binding = { ...document.binding, resource: 'mine' };
        await writeFile(join(out, file), fileText({ ...document, binding }));
      }
      const { out: files } = await applied(schedules);
      expect(files.edited).toHaveLength(2);
      for (const { drop } of files.edited) {
        expect(drop).not.toContain('delete');
        expect(drop).not.toContain('--labellers');
      }
      await apply(schedules, { apply: false, only: 'build,sweep', force: true });
      const result = await applied(schedules, { schedule: true });
      expect(result.out.edited).toEqual([]);
      expect(leftIn(result)).toEqual(['build', 'sweep']);
    });
  });

  it('keeps what the operator chose when the repository was renamed', async () => {
    const { schedules } = scheduler();
    git(root, 'init', '-q', cwd);
    git(cwd, 'remote', 'add', 'origin', 'https://github.com/acme/widgets');
    await writePack(`${PACK}  labelled:
    workflow: fixture-sweep
    resource: labelled
    overlap: queue
    event: { kind: label.changed, actions: [added] }
`);
    await apply(schedules, { out: undefined, schedule: true, labellers: 'alice' });
    expect(await firedFiles(schedules)).toHaveLength(2);
    const [drain] = await readdir(join(root, 'home', 'triggers'));
    await captureCli(['trigger', 'remove', basename(drain ?? '', '.json'), '--cwd', cwd]);

    git(cwd, 'remote', 'set-url', 'origin', 'https://github.com/new-owner/widgets');
    const result = await appliedOf(() =>
      apply(schedules, { repo: 'github.com/new-owner/widgets', out: undefined, json: true })
    );

    expect(result.left.map(({ name }) => name)).toEqual([
      expect.stringContaining('new-owner-widgets-follow-up'),
    ]);
    expect(await readdir(join(root, 'home', 'triggers'))).toEqual([]);
    const folder = join(root, 'home', 'bindings', 'new-owner', 'widgets');
    expect((await firedFiles(schedules)).map(file => dirname(file))).toEqual([folder, folder]);
    const events = Object.entries(await tree(join(getEventsPath(), 'bindings')));
    expect(events.map(([name]) => name)).toEqual([
      expect.stringContaining('new-owner-widgets-labelled'),
      expect.stringContaining('new-owner-widgets-opened'),
    ]);
    expect(JSON.parse(events[0]?.[1].toString() ?? '')).toMatchObject({
      settings: { labellers: ['alice'] },
    });
  });

  it('refuses while a timer fires an edited file of the old name, until that timer is removed', async () => {
    const { schedules } = scheduler();
    git(root, 'init', '-q', cwd);
    git(cwd, 'remote', 'add', 'origin', 'https://github.com/acme/widgets');
    await writePack(UPDATED);
    await apply(schedules, { out: undefined, schedule: true });
    const [old = ''] = await firedFiles(schedules);
    const document = JSON.parse(await readFile(old, 'utf8')) as { schedule: object };
    const edited = fileText({
      ...document,
      schedule: { ...document.schedule, intervalSeconds: 86400 },
    });
    await writeFile(old, edited);
    await apply(schedules, { out: undefined });

    git(cwd, 'remote', 'set-url', 'origin', 'https://github.com/new-owner/widgets');
    const applyRenamed = () =>
      appliedOf(() =>
        apply(schedules, { repo: 'github.com/new-owner/widgets', out: undefined, json: true })
      );
    await expect(applyRenamed()).rejects.toThrow(
      `archon trigger schedule remove --config ${shellWord(old)}`
    );
    expect(await intervalFiring(schedules, old)).toBe(86400);

    await captureCommand({}, async () =>
      scheduleTimer({
        operation: 'remove',
        config: triggerConfigSchema.parse(JSON.parse(edited)),
        configPath: old,
        schedules,
        assertKnownRunAsUser: async () => {},
      })
    );
    const { timers, out: copies } = await applyRenamed();
    // Nothing runs at the pack's own rate until the operator schedules the new file.
    expect(await firedFiles(schedules)).toEqual([]);
    expect(timers.left).toHaveLength(1);
    expect(copies.edited.map(({ file }) => file)).toEqual([old]);
  });

  it('reports a new timer without --schedule and installs nothing', async () => {
    const { calls, definitions, schedules } = scheduler();
    await writePack(UPDATED);
    await apply(schedules);
    expect(calls).toEqual([]);
    expect(existsSync(definitions)).toBe(false);
    expect(logSpy.mock.calls.flat().join('\n')).toContain(
      `new timer, not scheduled: archon trigger schedule install --config ${shellWord(join(out, await fileFor('sweep')))}`
    );
  });
});

describe('archon pack bindings --apply after the repository was renamed', () => {
  const triggers = () => join(root, 'home', 'triggers');
  const NEW_REPO = 'git.example.com/new-owner/widgets';

  /** The checkout registered as acme/widgets, with the pack's rules applied for it. */
  async function applied(extra: Partial<PackBindingsOptions> = {}) {
    await asKnownUser();
    await writePack(RUN_ENDED_DECLARATION);
    git(root, 'init', '-q', cwd);
    const url = 'https://git.example.com/acme/widgets';
    git(cwd, 'remote', 'add', 'origin', url);
    const project = await codebaseDb.createCodebase({
      name: 'acme/widgets',
      repository_url: url,
      default_cwd: cwd,
    });
    await packCommand('bindings', ['fixture'], options({ apply: true, ...extra }));
    return project;
  }
  const rename = ({ id }: { id: string }) =>
    codebaseDb.renameCodebase(id, 'new-owner/widgets', 'new-owner/widgets');
  const applyRenamed = (extra: Partial<PackBindingsOptions> = {}) =>
    appliedOf(() =>
      packCommand(
        'bindings',
        ['fixture'],
        options({ apply: true, json: true, repo: NEW_REPO, ...extra })
      )
    );

  /** The starts the end of `fixture-plan` makes on an item of the project, by the rules there now. */
  async function endStage(runId: string) {
    const projectKeyOf = (path: string) => registeredProjectKeyForPath(path, codebaseDb);
    const projectKey = await projectKeyOf(cwd);
    const { bindings } = await readOnBindings(triggers());
    const metadata: WorkflowRun['metadata'] = {
      dispatch: { base_branch: '', pack: 'fixture', pack_workflow: 'fixture-plan' },
    };
    const { receipts } = await runEndStarts(
      bindings,
      {
        run: {
          id: runId,
          item_id: 'item-1',
          workflow_name: 'fixture-plan',
          metadata,
        } as WorkflowRun,
        declaredInputs: ['issue'],
        outcomeForm: { kind: 'enum', values: ['planned', 'blocked'] },
        outcome: { kind: 'enum', value: 'planned' },
        result: { plan: 'p' },
        inputs: { issue: 'i' },
      },
      {
        triggersDirectory: triggers,
        getItem: async id => ({ id, key: 'issue-1', projectKey }) as WorkflowItem,
        projectKeyOf,
        endedCheckout: () => Promise.reject(new Error('no checkout here')),
        readItemAnswers: () => Promise.reject(new Error('no answers here')),
      }
    );
    return receipts;
  }
  const resourceOf = ({ bindings }: SourceReceiptAcceptance) =>
    bindings.map(({ resource }) => resource);

  it('the end of a stage starts the next one once, and the plan lists the old rules before anything changes', async () => {
    // The default --out holds the repository's name, so the new set goes to another folder.
    const project = await applied({ out: undefined });
    const old = (await readdir(triggers())).sort();
    expect((await endStage('run-1')).map(resourceOf)).toEqual([
      ['fixture:git.example.com/acme/widgets:build'],
    ]);
    await rename(project);

    const home = join(root, 'home');
    const files = async () =>
      (await readdir(home, { recursive: true })).filter(name => name.endsWith('.json')).sort();
    const before = await files();
    const planned = await applyRenamed({ out: undefined, dryRun: true });
    expect(planned.renamed.map(({ from }) => from).sort()).toEqual(old);
    expect(planned.unchecked).toContain('waitingStarts');
    expect(await files()).toEqual(before);

    const { renamed, out: copies } = await applyRenamed({ out: undefined });
    expect(renamed).toEqual(planned.renamed);
    expect((await readdir(triggers())).sort()).toEqual(renamed.map(({ to }) => to).sort());
    expect(copies.renamed).toEqual(renamed);
    expect(await readdir(join(home, 'bindings', 'acme', 'widgets'))).toEqual([]);
    expect((await endStage('run-2')).map(resourceOf)).toEqual([
      ['fixture:git.example.com/new-owner/widgets:build'],
    ]);
  });

  it('changes no active rule without --apply', async () => {
    const project = await applied({ out: undefined });
    const rules = async () =>
      Promise.all(
        (await readdir(triggers()))
          .sort()
          .map(async name => [name, await readFile(join(triggers(), name), 'utf8')])
      );
    const before = await rules();
    await rename(project);
    await packCommand('bindings', ['fixture'], options({ repo: NEW_REPO, out: undefined }));
    expect(await rules()).toEqual(before);
    expect((await endStage('run-1')).map(resourceOf)).toEqual([
      ['fixture:git.example.com/acme/widgets:build'],
    ]);
  });

  it('removes the old rules of an install that already applied under the new name', async () => {
    const project = await applied();
    const old = new Map<string, string>();
    for (const name of await readdir(triggers()))
      old.set(name, await readFile(join(triggers(), name), 'utf8'));
    await rename(project);
    await applyRenamed();
    for (const [name, text] of old) await writeFile(join(triggers(), name), text);

    const { removed, unchanged } = await applyRenamed();
    expect(removed.sort()).toEqual([...old.keys()].sort());
    expect((await readdir(triggers())).sort()).toEqual([...unchanged].sort());
  });

  it('names a start that still waits under an old rule', async () => {
    const project = await applied();
    const [receipt] = await endStage('run-1');
    if (receipt === undefined) throw new Error('no start matched');
    const store = createWorkflowStore();
    await store.acceptStartReceipt(receipt);
    const [waiting] = await store.listHeldStarts();
    await rename(project);

    const result = await applyRenamed();
    const [bindingId] = receipt.bindings.map(binding => binding.bindingId);
    expect(result.waiting).toEqual([
      {
        startId: waiting?.startId ?? '',
        workflow: 'fixture-build',
        item: 'issue-1',
        rule: `${bindingId ?? ''}.json`,
      },
    ]);
  });
});

describe('archon pack bindings --apply: clock rules', () => {
  beforeEach(asKnownUser);
  const triggers = () => join(root, 'home', 'triggers');
  const report = (at: string, days: string, mode: string) => `bindings:
  report:
    workflow: fixture-sweep
    resource: report
    overlap: queue
    clock: { at: "${at}", days: ${days} }
    inputs: { mode: ${mode} }
`;
  const applied = (extra: Partial<PackBindingsOptions> = {}) =>
    appliedOf(() =>
      packCommand('bindings', ['fixture'], options({ apply: true, json: true, ...extra }))
    );
  const rule = async () => {
    const [entry, ...others] = (await readWatchedBindings(triggers())).clock;
    expect(others).toEqual([]);
    if (entry === undefined) throw new Error('Expected a clock rule');
    return entry;
  };
  const trigger = async (...words: string[]) => {
    const { status, output } = await captureCli(['trigger', ...words, '--cwd', cwd]);
    if (status !== 0) throw new Error(output);
  };
  // No machine that runs this is there, so a zone an apply took from the machine would show.
  const ZONE = 'Pacific/Chatham';

  it('registers it and prints its next time and zone; --time-zone needs a clock binding', async () => {
    await writePack(report('08:00', 'weekdays', 'fast'));
    const next = '2027-01-04T08:00:00+13:45';
    // Monday 07:59:59 there.
    setSystemTime(new Date('2027-01-03T18:14:59.999Z'));
    try {
      const { clocks, added } = await applied({ timeZone: ZONE });
      expect(added).toHaveLength(1);
      expect((await rule()).clock).toEqual({ at: '08:00', days: 'weekdays', timeZone: ZONE });
      const { bindingId } = (await rule()).binding;
      expect(clocks).toEqual([{ bindingId, name: 'report', next, timeZone: ZONE }]);
      logSpy.mockClear();
      await packCommand('bindings', ['fixture'], options({ apply: true, dryRun: true }));
    } finally {
      setSystemTime();
    }
    const printed = logSpy.mock.calls.flat().join('\n');
    for (const said of [next, ZONE, 'archon trigger set', 'archon workflow wake schedule install'])
      expect(printed).toContain(said);

    await writePack(RUN_ENDED_DECLARATION);
    await asKnownUser();
    await expect(applied({ timeZone: ZONE })).rejects.toThrow('none of the bindings written');
  });

  it("keeps what the operator chose while the pack's changes arrive, also after a rename", async () => {
    git(root, 'init', '-q', cwd);
    git(cwd, 'remote', 'add', 'origin', 'https://github.com/acme/widgets');
    const acme = { repo: 'github.com/acme/widgets', out: undefined };
    await writePack(report('08:00', 'weekdays', 'fast'));
    await applied({ ...acme, timeZone: ZONE });
    await trigger('set', (await rule()).binding.bindingId, '--at', '07:30');

    await writePack(report('09:00', 'daily', 'slow'));
    const { edited, replaced } = await applied(acme);
    expect([edited, replaced.length]).toEqual([[], 1]);
    const chosen = { at: '07:30', days: 'daily', timeZone: ZONE };
    const after = await rule();
    expect(after.clock).toEqual(chosen as typeof after.clock);
    expect(after.binding.launch.inputs).toEqual({ mode: 'slow' });
    expect((await applied(acme)).unchanged).toHaveLength(1);

    git(cwd, 'remote', 'set-url', 'origin', 'https://github.com/new-owner/widgets');
    await applied({ ...acme, repo: 'github.com/new-owner/widgets' });
    const renamed = await rule();
    expect(renamed.pack?.repository).toBe('github.com/new-owner/widgets');
    expect(renamed.clock).toEqual(chosen as typeof renamed.clock);
  });

  it('writes the chosen time without --apply too, so registering that file loses nothing', async () => {
    await writePack(report('08:00', 'weekdays', 'fast'));
    await applied({ timeZone: ZONE });
    await trigger('set', (await rule()).binding.bindingId, '--at', '07:30');
    await packCommand('bindings', ['fixture'], options({ force: true }));
    await trigger('add', join(out, await fileFor('report')));
    expect((await rule()).clock).toMatchObject({ at: '07:30', timeZone: ZONE });
  });

  it('keeps the chosen time of a rule that is turned off and on again', async () => {
    await writePack(report('08:00', 'weekdays', 'fast'));
    await applied({ timeZone: ZONE });
    const { bindingId } = (await rule()).binding;
    await trigger('set', bindingId, '--at', '07:30');
    await trigger('remove', bindingId);
    const { left } = await applied();
    await trigger('add', left[0]?.file ?? '');
    expect((await rule()).clock).toMatchObject({ at: '07:30', timeZone: ZONE });
  });

  it('keeps one the operator removed off, whatever the pack changes', async () => {
    await writePack(report('08:00', 'weekdays', 'fast'));
    await applied();
    await trigger('remove', (await rule()).binding.bindingId);
    await writePack(report('09:00', 'daily', 'fast'));
    const { left, clocks } = await applied();
    expect([left.length, clocks]).toEqual([1, []]);
    expect(await readdir(triggers())).toEqual([]);
  });

  it('refuses a zone for a file someone edited, which it keeps, until trigger set gives it', async () => {
    await writePack(report('08:00', 'weekdays', 'fast'));
    await applied({ timeZone: ZONE });
    const { file, binding } = await rule();
    const document = JSON.parse(await readFile(file, 'utf8')) as { binding: object };
    await writeFile(file, fileText({ ...document, binding: { ...document.binding, capacity: 3 } }));
    await writePack(report('09:00', 'weekdays', 'fast'));
    await expect(applied({ timeZone: 'UTC' })).rejects.toThrow('archon trigger set');
    await trigger('set', binding.bindingId, '--time-zone', 'UTC');
    const { edited, clocks } = await applied({ timeZone: 'UTC' });
    expect([edited.length, clocks[0]?.timeZone]).toEqual([1, 'UTC']);
  });
});

describe('archon pack bindings: asks-settled', () => {
  it("writes one trigger file that takes the asking run's checkout and its answers, and activates none", async () => {
    await asKnownUser();
    await writePack(ASKS_SETTLED_DECLARATION);
    await packCommand('bindings', ['fixture'], options());

    expect(existsSync(join(root, 'home', 'triggers'))).toBe(false);
    const [binding, ...others] = (await readAsksSettledBindings(out)).bindings;
    expect(others).toEqual([]);
    expect(binding?.trigger).toEqual({
      workflowName: 'fixture-ask',
      settled: 'answered',
      checkout: 'asking-run',
      inputs: { plan: { answers: true }, issue: { input: 'issue' } },
    });
    expect(binding?.binding.launch.isolation).toEqual({ kind: 'default' });
    expect(logSpy.mock.calls.flat().join('\n')).toContain(
      `archon trigger add ${shellWord(binding?.file ?? '')}`
    );
  });

  it('writes one trigger file per option a binding lists', async () => {
    await asKnownUser();
    await writePack(
      ASKS_SETTLED_DECLARATION.replace(
        'settled: answered,',
        'settled: answered, option: [keep, drop],'
      )
    );
    await packCommand('bindings', ['fixture'], options());

    const bindings = (await readAsksSettledBindings(out)).bindings;
    expect(bindings.map(entry => entry.trigger.option).sort()).toEqual(['drop', 'keep']);
    expect(logSpy.mock.calls.flat().join('\n')).toContain("# option 'keep'");
  });

  it.each([
    [
      'two bindings that both start when one option is chosen',
      `${ASKS_SETTLED_DECLARATION.replace('settled: answered,', 'settled: answered, option: keep,')}  build-on-answers:\n    workflow: fixture-build\n    resource: build\n    overlap: queue\n    asks_settled: { workflow: fixture-ask, settled: answered }\n    inputs:\n      plan: { answers: true }\n      issue: { input: issue }\n`,
      "starts when option 'keep' is chosen",
    ],
    [
      'an asking workflow that declares no returns.asks',
      ASKS_SETTLED_DECLARATION.replace('workflow: fixture-ask', 'workflow: fixture-plan'),
      "'fixture-plan' declares no returns.asks",
    ],
    [
      'an input the started workflow does not declare',
      ASKS_SETTLED_DECLARATION.replace('plan: { answers: true }', 'decisions: { answers: true }'),
      "does not declare input 'decisions'",
    ],
  ])('refuses %s, writing nothing', async (_case, declaration, reason) => {
    await asKnownUser();
    await writePack(
      `${declaration}  sweep:\n    workflow: fixture-sweep\n    resource: sweep\n    overlap: skip\n`
    );
    await expect(packCommand('bindings', ['fixture'], options())).rejects.toThrow(reason);
    expect(existsSync(out)).toBe(false);
  });
});

describe('archon pack bindings: start limits', () => {
  // `build` starts three times per item, again after `fixture-plan` completes on it; an
  // answer that settles `fixture-ask`'s asks allows it one more.
  const LIMITED = `${RUN_ENDED_DECLARATION.replace(
    '    overlap: queue\n',
    '    overlap: queue\n    limit: { starts: 3, reset_on: fixture-plan }\n'
  )}${ASKS_SETTLED_DECLARATION.replace('bindings:\n', '').replace(
    '    overlap: queue\n',
    '    overlap: queue\n    grants: build\n'
  )}`;

  it('writes one limit that every outcome file of a binding counts under, and the grant that names it', async () => {
    await asKnownUser();
    await writePack(LIMITED);
    await packCommand('bindings', ['fixture'], options());

    const [planned, blocked, ...more] = await runEndedIn(out);
    expect(more).toEqual([]);
    expect(planned?.binding.limit).toEqual({
      // Named without an outcome, so both files count under one name.
      name: expect.stringMatching(/^fixture-acme-widgets-build-[0-9a-f]{12}$/),
      starts: 3,
      resetOn: 'fixture-plan',
    });
    expect(blocked?.binding.limit).toEqual(planned?.binding.limit);
    const [grant] = (await readAsksSettledBindings(out)).bindings;
    expect(grant?.binding.grants).toBe(planned?.binding.limit?.name);
    expect(grant?.binding.limit).toBeUndefined();
  });

  it.each([
    ['an unknown binding', 'grants: build', 'grants: missing', "grants unknown binding 'missing'"],
    [
      'a binding with no limit',
      '    limit: { starts: 3, reset_on: fixture-plan }\n',
      '',
      "grants binding 'build', which declares no limit",
    ],
  ])('refuses a grant that names %s', async (_case, from, to, reason) => {
    await writePack(LIMITED.replace(from, to));
    await expect(packCommand('bindings', ['fixture'], options())).rejects.toThrow(reason);
  });

  it('refuses to load a pack whose limit declares at_limit, naming the field', async () => {
    await writePack(
      LIMITED.replace(
        'reset_on: fixture-plan }',
        'reset_on: fixture-plan, at_limit: fixture-plan }'
      )
    );
    await expect(packCommand('bindings', ['fixture'], options())).rejects.toThrow(
      `binding 'build' is invalid at 'limit': Unrecognized key: "at_limit"`
    );
    expect(existsSync(out)).toBe(false);
  });
});

describe('archon pack bindings: --labellers', () => {
  // A label binding with its own predicates, including a labeller list narrower than the
  // operator's, one with none, and a label wake, beside the fixture's timers, fire-only
  // binding and non-label event binding.
  const LABELLED = `${DECLARATION}  ordered:
    workflow: fixture-sweep
    resource: ordered
    overlap: queue
    event:
      kind: label.changed
      actions: [added]
      predicates:
        - { field: label.name, equals: factory }
        - { field: label.actor.login, in: [Wirasm] }
    item: { field: subject.number, prefix: issue- }
    inputs:
      number: { event: subject.number }
  any-label:
    workflow: fixture-sweep
    resource: any-label
    overlap: queue
    event:
      kind: label.changed
      actions: [added]
  relabelled:
    workflow: fixture-build
    resource: build
    overlap: queue
    event:
      kind: label.changed
      actions: [added]
    wake: { workflow: fixture-plan, wait: labelled, about: label.name }
    inputs:
      plan: { wait: true }
      issue: { event: label.name }
`;
  const LABEL_BINDINGS = ['ordered', 'any-label', 'relabelled'];
  const documents = async (): Promise<Record<string, Record<string, unknown>>> =>
    Object.fromEntries(
      await Promise.all(
        (await readdir(out)).map(
          async name => [name, (await readJson(name)) as Record<string, unknown>] as const
        )
      )
    );
  /** `archon pack bindings fixture …` as the CLI parses and routes it. */
  const cli = async (...flags: string[]): Promise<void> => {
    const args = [
      'pack',
      'bindings',
      'fixture',
      ...['--repo', 'github.com/acme/widgets', '--host', 'host-1', '--run-as', 'user-1'],
      ...['--out', out, ...flags],
    ];
    const { values, positionals } = parseArgs({
      args,
      options: cliArgOptions,
      allowPositionals: true,
      strict: true,
    });
    await runPack({
      values,
      positionals,
      command: 'pack',
      subcommand: 'bindings',
      cwd,
      effectiveCwd: cwd,
      json: values.json === true,
      inheritedEnv: process.env,
      forgeTrustedEnv: process.env,
      caller: OPERATOR_CALLER,
    });
  };

  it("keeps the labellers beside each label binding's generated part, which it leaves unchanged", async () => {
    await writePack(LABELLED);
    await cli('--cwd', cwd);
    const before = await documents();
    await cli('--cwd', cwd, '--labellers', 'Wirasm, octo,wirasm', '--force');

    const expected = { ...before };
    for (const id of LABEL_BINDINGS) {
      const file = await fileFor(id);
      expected[file] = { ...before[file], settings: { labellers: ['Wirasm', 'octo'] } };
    }
    // Every other file is what the command writes without the flag.
    expect(await documents()).toEqual(expected);
    // The pack's own, narrower labeller list stays beside the operator's.
    expect((await acceptedBinding('ordered')).selector.predicates).toEqual([
      { field: 'label.name', equals: 'factory' },
      { field: 'label.actor.login', in: ['Wirasm'] },
      { field: 'label.actor.login', in: ['Wirasm', 'octo'] },
    ]);
  });

  it('names the limited bindings in --json', async () => {
    await writePack(LABELLED);
    let json = '';
    const write = spyOn(process.stdout, 'write').mockImplementation(((
      chunk: string | Uint8Array,
      ...rest: unknown[]
    ) => {
      json += typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
      (rest.find(arg => typeof arg === 'function') as (() => void) | undefined)?.();
      return true;
    }) as typeof process.stdout.write);
    try {
      await cli('--cwd', cwd, '--only', 'opened,ordered', '--labellers', 'Wirasm', '--json');
    } finally {
      write.mockRestore();
    }
    const { written } = JSON.parse(json.slice(json.lastIndexOf('\n{\n') + 1)) as {
      written: Record<string, unknown>[];
    };
    expect(written.map(({ id, labellers }) => ({ id, labellers }))).toEqual([
      { id: 'opened', labellers: undefined },
      { id: 'ordered', labellers: ['Wirasm'] },
    ]);
  });

  it.each([
    [['--only', 'sweep,opened', '--labellers', 'Wirasm']],
    [['--labellers', 'Wirasm,,octo']],
    [['--labellers', ' ']],
  ])('refuses %p and writes nothing', async flags => {
    await writePack(LABELLED);
    await expect(cli('--cwd', cwd, ...flags)).rejects.toThrow();
    expect(existsSync(out)).toBe(false);
  });
});

describe('archon pack: a pack folder as the workflow source', () => {
  /** The fixture pack as its author keeps it: its own folder, manifest at the root. */
  async function writePackFolder(): Promise<string> {
    const dir = join(root, 'fixture-pack');
    await mkdir(join(dir, '.archon'), { recursive: true });
    await writeFile(
      join(dir, '.archon', 'config.yaml'),
      'defaults:\n  loadDefaultWorkflows: false\n  loadDefaultCommands: false\n'
    );
    await writeFile(
      join(dir, 'archon-plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        kind: 'workflow-pack',
        name: 'fixture',
        description: 'd',
        entrypoints: { 'fixture-sweep': 'fixture-sweep/fixture-sweep.yaml' },
      })
    );
    await mkdir(join(dir, '.pack'), { recursive: true });
    await writeFile(join(dir, '.pack', 'pack.yaml'), DECLARATION);
    await writeWorkflow(
      dir,
      'fixture-sweep',
      'name: fixture-sweep\ndescription: d\nnodes:\n  - id: a\n    bash: echo hi\n'
    );
    return dir;
  }

  it('graph and bindings read the folder and say which copy they loaded', async () => {
    const source = await writePackFolder();
    await mkdir(cwd, { recursive: true });

    await packCommand('graph', ['fixture'], options({ workflowSource: source }));
    const printed = logSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(printed).toContain(`Pack 'fixture' loaded from ${source} (project`);
    expect(printed).toContain('fixture-sweep');

    let json = '';
    const write = spyOn(process.stdout, 'write').mockImplementation(((
      chunk: string | Uint8Array,
      ...rest: unknown[]
    ) => {
      json += typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
      (rest.find(arg => typeof arg === 'function') as (() => void) | undefined)?.();
      return true;
    }) as typeof process.stdout.write);
    try {
      await packCommand(
        'bindings',
        ['fixture'],
        options({ workflowSource: source, only: 'sweep,after', json: true })
      );
    } finally {
      write.mockRestore();
    }
    // The test process's logger shares stdout; the command's payload is the last document.
    expect(JSON.parse(json.slice(json.lastIndexOf('\n{\n') + 1))).toMatchObject({
      loaded: [{ source: 'project', key: 'fixture', dir: source }],
      otherCopies: [],
    });
  });

  it('refuses a binding to a workflow the manifest does not list, as an installed copy does', async () => {
    const source = await writePackFolder();
    await writeWorkflow(
      source,
      'fixture-helper',
      'name: fixture-helper\ndescription: d\nnodes:\n  - id: a\n    bash: echo hi\n'
    );
    // It wakes the unlisted workflow and reads an input that workflow does not declare: the
    // refusal comes first, as validate and an installed copy give it.
    await writeFile(
      join(source, '.pack', 'pack.yaml'),
      `bindings:
  helper:
    workflow: fixture-sweep
    resource: helper
    overlap: queue
    event: { kind: check.changed, actions: [changed] }
    wake: { workflow: fixture-helper, wait: checks, about: check.revision }
    inputs:
      issue: { input: undeclared }
`
    );
    await mkdir(cwd, { recursive: true });

    await expect(
      packCommand(
        'bindings',
        ['fixture'],
        options({ workflowSource: source, repo: 'github.com/acme/widgets' })
      )
    ).rejects.toThrow(
      "Binding 'helper' names workflow 'fixture-helper', which pack 'fixture' does not provide."
    );
    expect(existsSync(out)).toBe(false);
  });

  it('tells a listed workflow that did not load from one the manifest does not list', async () => {
    const source = await writePackFolder();
    const manifestFile = join(source, 'archon-plugin.json');
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
    manifest.entrypoints['fixture-plan'] = 'fixture-plan/fixture-plan.yaml';
    await writeFile(manifestFile, JSON.stringify(manifest));
    await writeWorkflow(source, 'fixture-plan', 'name: fixture-plan\nnodes: [\n');
    await mkdir(cwd, { recursive: true });
    const refusal = async (workflow: string, wakes: string): Promise<string> => {
      await writeFile(
        join(source, '.pack', 'pack.yaml'),
        `bindings:
  one:
    workflow: ${workflow}
    resource: one
    overlap: queue
    event: { kind: check.changed, actions: [changed] }
    wake: { workflow: ${wakes}, wait: checks, about: check.revision }
`
      );
      const error = await packCommand(
        'bindings',
        ['fixture'],
        options({ workflowSource: source })
      ).catch((caught: unknown) => caught);
      if (!(error instanceof Error)) throw new Error('pack bindings did not refuse');
      return error.message;
    };

    const alone = await refusal('fixture-plan', 'fixture-sweep');
    expect(alone).toContain("names workflow 'fixture-plan', which the archon-plugin.json");
    expect(alone).toContain('fixture-plan.yaml');
    expect(alone).not.toContain('does not provide');
    const both = await refusal('fixture-plan', 'ghost');
    expect(both).toStartWith(
      "Binding 'one' names workflow 'ghost', which pack 'fixture' does not provide.\n"
    );
    expect(both).toContain(alone);
  });

  it('refuses a binding to a workflow Git ignores, which a run of the folder leaves out', async () => {
    const source = await writePackFolder();
    const ignored = join('fixture-sweep', 'fixture-sweep.yaml');
    await writeWorkflow(
      source,
      'fixture-other',
      'name: fixture-other\ndescription: d\nnodes:\n  - id: a\n    bash: echo hi\n'
    );
    await writeFile(join(source, '.gitignore'), 'fixture-sweep/\n');
    git(source, 'init', '-q');
    await mkdir(cwd, { recursive: true });

    await expect(
      packCommand('bindings', ['fixture'], options({ workflowSource: source, only: 'sweep' }))
    ).rejects.toThrow(join(source, ignored));
    expect(existsSync(out)).toBe(false);
  });

  /**
   * The pack folder also installed as acme/fixture, the way `archon plugin add` leaves it,
   * and a checkout whose discovery sees only that installed copy.
   */
  async function installCopy(source: string): Promise<void> {
    const pluginsDir = join(root, 'home', 'plugins');
    const id = 'acme/fixture';
    const commit = 'a'.repeat(40);
    await cp(source, packTreePath(pluginsDir, id, commit), {
      recursive: true,
      filter: path => !path.includes(`${source}/.archon`),
    });
    const manifest = JSON.parse(await readFile(join(source, 'archon-plugin.json'), 'utf8'));
    const receipt = receiptPath(pluginsDir, id);
    await mkdir(dirname(receipt), { recursive: true });
    await writeFile(
      receipt,
      JSON.stringify({
        schemaVersion: 1,
        id,
        manifest,
        commit,
        installedAt: new Date(0).toISOString(),
      })
    );
    await mkdir(join(cwd, '.archon'), { recursive: true });
    await writeFile(
      join(cwd, '.archon', 'config.yaml'),
      'defaults:\n  loadDefaultWorkflows: false\n  loadDefaultCommands: false\n'
    );
  }

  it('with an installed copy too, the hint to use it drops --workflow-source, and following it works', async () => {
    const source = await writePackFolder();
    await installCopy(source);

    await packCommand('graph', ['fixture'], options({ workflowSource: source }));
    const printed = logSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(printed).toContain("Drop --workflow-source and name 'acme.fixture' to use it.");

    // Following the hint: the installed copy, discovered from the checkout.
    await packCommand('bindings', ['acme.fixture'], options({ only: 'sweep' }));
    const document = await readJson(await fileFor('sweep'));
    const written = JSON.stringify(document);
    expect(written).toContain('acme/fixture:fixture-sweep');
    expect(written).not.toContain(source);
    // The installed copy's receipt names its commit, recorded as the version it came from.
    expect((document as { pack: unknown }).pack).toEqual({
      key: 'acme.fixture',
      repository: 'git.example.com/acme/widgets',
      binding: 'sweep',
      version: 'a'.repeat(40),
      digest: expect.any(String),
    });
  });

  /**
   * The fixture pack folder with a run-ended binding, which generation checks against its
   * workflow source, so an installed-only key is refused there and not only at start.
   */
  async function writeRunEndedPackFolder(): Promise<string> {
    const dir = await writePackFolder();
    await writeFile(
      join(dir, 'archon-plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        kind: 'workflow-pack',
        name: 'fixture',
        description: 'd',
        entrypoints: {
          'fixture-plan': 'fixture-plan/fixture-plan.yaml',
          'fixture-build': 'fixture-build/fixture-build.yaml',
        },
      })
    );
    await writeFile(join(dir, '.pack', 'pack.yaml'), RUN_ENDED_DECLARATION);
    await writeWorkflow(dir, 'fixture-plan', PLAN_WORKFLOW);
    await writeWorkflow(dir, 'fixture-build', BUILD_WORKFLOW);
    return dir;
  }

  async function bindInstalledKey(workflowSource: string): Promise<string> {
    const config = join(root, 'run.yaml');
    await writeFile(config, 'assistants: {}\n');
    const refused = await packCommand(
      'bindings',
      ['acme.fixture'],
      options({ workflowSource, config })
    ).then(
      () => undefined,
      (error: unknown) => (error as Error).message
    );
    if (refused === undefined) throw new Error('pack bindings did not refuse');
    expect(existsSync(out)).toBe(false);
    return refused;
  }

  it("names the folder's key once when the given key names only the installed copy", async () => {
    const source = await writeRunEndedPackFolder();
    await installCopy(source);

    const refused = await bindInstalledKey(source);

    // One line, in place of one refusal per binding and outcome.
    expect(refused.split('\n')).toEqual([expect.stringContaining(`--workflow-source ${source}`)]);
    expect(refused).toContain("'acme.fixture' names the installed copy");
    expect(refused).toContain("name 'fixture'");
  });

  it("names the folder's key when its workflows fail to load, and keeps their load errors", async () => {
    const source = await writeRunEndedPackFolder();
    await installCopy(source);
    await writeWorkflow(source, 'fixture-build', 'name: fixture-build\nnodes: [\n');

    const refused = await bindInstalledKey(source);

    expect(refused).toContain("name 'fixture'");
    expect(refused).toContain('Discovery reported these load errors:\n');
    expect(refused).toContain('fixture-build');
    expect(refused).not.toContain('is not in the workflow source');
  });

  it('keeps the per-binding refusal when the folder declares another owner than the installed key', async () => {
    await asKnownUser();
    const source = await writeRunEndedPackFolder();
    await installCopy(source);
    const manifestFile = join(source, 'archon-plugin.json');
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
    await writeFile(manifestFile, JSON.stringify({ ...manifest, owner: 'other' }));

    const refused = await bindInstalledKey(source);

    expect(refused).toContain('is not in the workflow source');
    expect(refused).not.toContain('is the folder of pack');
  });

  it('keeps the per-binding refusal when the source is not a pack folder', async () => {
    await asKnownUser();
    await installCopy(await writeRunEndedPackFolder());
    const source = join(root, 'plain-source');
    await mkdir(join(source, '.archon'), { recursive: true });
    await writeFile(
      join(source, '.archon', 'config.yaml'),
      'defaults:\n  loadDefaultWorkflows: false\n  loadDefaultCommands: false\n'
    );

    const refused = await bindInstalledKey(source);

    expect(refused).toContain("Binding 'build'");
    expect(refused).toContain('is not in the workflow source');
    expect(refused).not.toContain('is the folder of pack');
  });
});
