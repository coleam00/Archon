/**
 * `archon pack graph <pack>`: the pack's stage graph in this install (`readPackGraph`).
 *
 * `archon pack bindings <pack>`: write the trigger bindings a pack recommends as files for
 * one repository.
 *
 * The pack declares each binding once (`bindings:` in its `.pack/pack.yaml`); the operator
 * supplies the repository, and optionally the host, the run-as user, the checkout and the
 * output folder (each has a default on one machine, printed when used), the default run
 * config of their starts (an item in flight keeps its own) and where the pack's workflows
 * are discovered.
 *
 * Every file goes to `--out` and nothing registers it: the operator still runs
 * `archon trigger fire` and `archon trigger schedule install` for a timer binding, adds an
 * event binding to the source plugin's configuration, and copies a run-ended or
 * asks-settled file into the triggers directory, where the engine reads it. A fire-only
 * file is what a run or an operator passes to `archon trigger fire`.
 *
 * One invalid run-ended or asks-settled file in the triggers directory fails item runs on
 * the whole install, so every such file is checked as `archon trigger check` checks it
 * before anything is written.
 */
import { createHash } from 'node:crypto';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { githubWebhookSourceConfigSchema } from '@archon/adapters/forge/github/source-config';
import { loadConfig } from '@archon/core/config/config-loader';
import { loadWorkflowRunConfigFile } from '@archon/core/config/run-config';
import { loadStoreSelection } from '@archon/core/config/store-selection';
import * as codebaseDb from '@archon/core/db/codebases';
import { listSlotOccupancy } from '@archon/core/db/resource-slots';
import {
  registeredProjectForPath,
  registeredProjectKeyForPath,
} from '@archon/core/services/codebase-checkout-resolver';
import {
  assertCheckoutRemote,
  ProjectRegistrationError,
} from '@archon/core/services/registration-remote';
import { findRepoRoot } from '@archon/git';
import { getArchonHome } from '@archon/paths';
import { readPackGraph } from '@archon/core/workflows/pack-graph';
import { asksSettledTriggerCheck } from '@archon/core/workflows/asks-settled';
import {
  type AsksSettledBinding,
  getTriggersPath,
  launchProjectKey,
  type OnBinding,
  type RunEndedBinding,
  runEndedTriggerCheck,
} from '@archon/core/workflows/run-ended';
import { packWakeInputProblems } from '@archon/core/workflows/declared-inputs';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import { providerRegistry } from '@archon/providers';
import { FileStoreUnsupportedError } from '@archon/workflows/file-store';
import {
  type KindedPackBinding,
  kindedPackBinding,
  type PackBinding,
  type PackBindingInput,
  type PackEventBinding,
  type PackBindingKind,
} from '@archon/workflows/schemas/pack-bindings';
import {
  type PackCopy,
  packCopies,
  type PackGraph,
  bindingWorkflowNames,
  packWorkflowName,
  packWorkflows,
} from '@archon/workflows/pack-graph';
import { packBindingScope, packBindingWorkflowMissing } from '@archon/workflows/pack-binding-rule';
import { liveSourceRoots } from '@archon/workflows/workflow-source';
import { arrowText, groupLines } from './pack-graph-text';
import { writeJsonLine } from '../utils/stdout';
import { triggerConfigSchema } from '@archon/workflows/schemas/resource-start';
import type {
  AsksSettledInputSource,
  RunEndedInputSource,
} from '@archon/workflows/schemas/binding-input-source';
import { loadWorkflows } from './workflow-list';
import { loadedLine, otherCopyLine } from './pack-copies';
import { checkReplacedFiles } from './pack-replaced-files';
import { withOneDefinitionsRead } from '@archon/core/workflows/definition-source';
import { cliRunAsUser } from '../utils/cli-run-as';
import { createCliWorkflowHost } from '../utils/workflow-host';

export interface PackBindingsOptions {
  /**
   * `--cwd`: the checkout the bindings launch in, and where the pack is discovered from.
   * Omitted, `pack graph` reads the current directory and `pack bindings` the checkout
   * that holds it, when one of its remotes is `--repo`.
   */
  cwd?: string;
  repo?: string;
  host?: string;
  runAs?: string;
  out?: string;
  /**
   * The default run config of the written bindings' starts (`launch.configSource`). A start
   * on an item whose latest run recorded a config carries that one instead.
   */
  config?: string;
  /** Where the pack's workflows are discovered when it does not live in the checkout. */
  workflowSource?: string;
  only?: string;
  force?: boolean;
  json?: boolean;
}

const USAGE =
  'Usage: archon pack bindings <pack> --repo <host>/<owner>/<name> [--host <host-id>] [--run-as <user-id>] [--cwd <checkout>] [--out <dir>] [--config <file>] [--workflow-source <dir>] [--only <id,...>] [--force]';

interface Target {
  packKey: string;
  repo: { host: string; path: string };
  hostId: string;
  runAsUserId: string;
  cwd: string;
  outDir: string;
  configSource?: string;
  discoveryCwd?: string;
}

interface Generated {
  id: string;
  kind: PackBindingKind;
  path: string;
  document: unknown;
  /** The outcome a run-ended file starts on; one file per outcome. */
  outcome?: string;
  /** The option an asks-settled file starts on; one file per option, when it names any. */
  option?: string;
}

function parseRepo(repo: string): Target['repo'] {
  const match = /^([A-Za-z0-9.-]+)\/([\w.-]+(?:\/[\w.-]+)+)$/.exec(repo);
  if (!match?.[1] || !match[2])
    throw new Error(`--repo must be <host>/<owner>/<name>, such as github.com/acme/widgets`);
  return { host: match[1], path: match[2] };
}

/**
 * One name for a binding's file, its binding id and its source instance. The readable
 * part flattens the repository path, so `a-b/c` and `a/b-c` read alike; the digest of the
 * whole identity keeps distinct packs, hosts, repositories and values apart. `value` is
 * the outcome or option a file starts on, for a binding written as one file per value.
 */
function bindingName(target: Target, id: string, value?: string): string {
  const { packKey, repo } = target;
  const identity = [packKey, repo.host, repo.path, id, ...(value === undefined ? [] : [value])];
  const digest = createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 12);
  const slug = value
    ?.toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replaceAll(/^-|-$/g, '');
  const readable = [packKey, repo.path.replaceAll('/', '-'), id, ...(slug ? [slug] : [])];
  return `${readable.join('-')}-${digest}`;
}

function bindingPath(target: Target, id: string, value?: string): string {
  return join(target.outDir, `${bindingName(target, id, value)}.json`);
}

/**
 * An input read from the run that ended or left the asks. Pack load lets the ended item's
 * key reach only a run-ended binding, and every written file is checked by the trigger
 * loader's schema before it is written.
 */
type RunInputSource = RunEndedInputSource | AsksSettledInputSource;

/**
 * The trigger files a run-ended or asks-settled binding is written as: one per outcome for
 * a run-ended binding, and for an asks-settled binding one per option, or one when it names
 * no option, under the name it had before options existed.
 */
function onFiles(
  id: string,
  kinded: Extract<KindedPackBinding, { kind: 'asks_settled' | 'run_ended' }>,
  pack: DeclaredPack,
  target: Target,
  intent: Record<string, unknown>,
  fromRun: Record<string, RunInputSource>
): Generated[] {
  const mapped = Object.keys(fromRun).length > 0 ? { inputs: fromRun } : {};
  const file = (name: string, on: Record<string, unknown>) => ({
    version: 1,
    sourceInstanceId: name,
    binding: { ...intent, bindingId: name, bindingRevision: null },
    on,
  });
  if (kinded.kind === 'asks_settled') {
    const { workflow, settled, option, checkout } = kinded.binding.asks_settled;
    const workflowName = workflowNameFor(pack, id, workflow);
    const options =
      option === undefined ? [undefined] : typeof option === 'string' ? [option] : option;
    return options.map(value => {
      const asksSettled = {
        workflowName,
        settled,
        ...(value === undefined ? {} : { option: value }),
        ...(checkout === undefined ? {} : { checkout }),
        ...mapped,
      };
      return {
        id,
        kind: kinded.kind,
        path: bindingPath(target, id, value),
        ...(value === undefined ? {} : { option: value }),
        document: file(bindingName(target, id, value), { asksSettled }),
      };
    });
  }
  const { workflow, outcome, checkout, linked } = kinded.binding.run_ended;
  const workflowName = workflowNameFor(pack, id, workflow);
  return (typeof outcome === 'string' ? [outcome] : outcome).map(value => {
    const runEnded = {
      workflowName,
      outcome: value,
      ...(checkout === undefined ? {} : { checkout }),
      ...(linked === undefined ? {} : { linked }),
      ...mapped,
    };
    return {
      id,
      kind: kinded.kind,
      path: bindingPath(target, id, value),
      outcome: value,
      document: file(bindingName(target, id, value), { runEnded }),
    };
  });
}

function generate(
  id: string,
  binding: PackBinding,
  pack: DeclaredPack,
  target: Target
): Generated[] {
  const literals: Record<string, string> = {};
  const fields: Record<string, { source: 'field'; field: string }> = {};
  const fromRun: Record<string, RunInputSource> = {};
  let waitInput: string | undefined;
  const resolveInput = (name: string, input: PackBindingInput): void => {
    if (typeof input === 'string') literals[name] = input;
    else if ('repo' in input) literals[name] = target.repo[input.repo];
    else if ('binding' in input) literals[name] = bindingPath(target, input.binding);
    else if ('event' in input) fields[name] = { source: 'field', field: input.event };
    else if ('wait' in input) waitInput = name;
    else fromRun[name] = input;
  };
  for (const [name, input] of Object.entries(binding.inputs)) resolveInput(name, input);

  const scope =
    binding.resource_scope === 'host' ? target.hostId : `${target.repo.host}/${target.repo.path}`;
  const intent = {
    bindingId: bindingName(target, id),
    hostId: target.hostId,
    runAsUserId: target.runAsUserId,
    resource: `${target.packKey}:${scope}:${binding.resource}`,
    capacity: binding.capacity,
    overlap: binding.overlap,
    launch: {
      cwd: target.cwd,
      workflowName: workflowNameFor(pack, id, binding.workflow),
      inputs: literals,
      ...(target.discoveryCwd === undefined ? {} : { discoveryCwd: target.discoveryCwd }),
      ...(target.configSource === undefined ? {} : { configSource: target.configSource }),
      isolation: binding.isolation,
    },
    ...limitFields(id, binding, pack, target),
  };
  const kinded = kindedPackBinding(binding);
  if (kinded.kind === 'asks_settled' || kinded.kind === 'run_ended')
    return onFiles(id, kinded, pack, target, intent, fromRun);
  const path = bindingPath(target, id);
  // A timer and a fire-only binding are the same `trigger fire --config` file; only the
  // timer carries a schedule.
  const fireConfig = {
    version: 1,
    sourceInstanceId: bindingName(target, id),
    binding: { ...intent, bindingRevision: null },
  };
  switch (kinded.kind) {
    case 'fire':
      return [
        {
          id,
          kind: kinded.kind,
          path,
          document: {
            ...fireConfig,
            ...(kinded.binding.item ? { item: kinded.binding.item } : {}),
          },
        },
      ];
    case 'timer':
      return [
        {
          id,
          kind: kinded.kind,
          path,
          document: {
            ...fireConfig,
            schedule: {
              intervalSeconds: kinded.binding.schedule.interval_seconds,
              runAtLoad: false,
            },
          },
        },
      ];
    case 'event':
      return [
        {
          id,
          kind: kinded.kind,
          path,
          document: {
            ...intent,
            selector: { ...kinded.binding.event, repository: target.repo },
            inputMapping: fields,
            ...(kinded.binding.item ? { item: kinded.binding.item } : {}),
            ...wakeDocument(kinded.binding.wake, pack, id, waitInput, fromRun),
          },
        },
      ];
  }
}

/**
 * A binding's `limit` and `grants` as the engine reads them. The limit is named after the
 * binding without an outcome or option, so every file it is written as counts under one
 * name, and a grant names the granted binding the same way.
 */
function limitFields(
  id: string,
  binding: PackBinding,
  pack: DeclaredPack,
  target: Target
): Record<string, unknown> {
  const { limit } = binding;
  const grants = 'grants' in binding ? binding.grants : undefined;
  return {
    ...(limit === undefined
      ? {}
      : {
          limit: {
            name: bindingName(target, id),
            starts: limit.starts,
            ...(limit.reset_on === undefined
              ? {}
              : { resetOn: workflowNameFor(pack, id, limit.reset_on) }),
          },
        }),
    ...(grants === undefined ? {} : { grants: bindingName(target, grants) }),
  };
}

/**
 * The plugin's `wake` for a binding that declares one, with its workflow's installed name.
 * The inputs read from the waiting run and its item (`fromRun`) go into `wake.inputs`,
 * since the engine maps them when it matches the wait.
 */
function wakeDocument(
  wake: PackEventBinding['wake'],
  pack: DeclaredPack,
  id: string,
  input: string | undefined,
  fromRun: Record<string, RunInputSource>
): Record<string, unknown> {
  if (wake === undefined) return {};
  return {
    wake: {
      workflow: workflowNameFor(pack, id, wake.workflow),
      wait: wake.wait,
      about: { field: wake.about },
      ...(input === undefined ? {} : { input }),
      ...(Object.keys(fromRun).length > 0 ? { inputs: fromRun } : {}),
      ...(wake.checkout === undefined ? {} : { checkout: wake.checkout }),
    },
  };
}

/**
 * Check a generated document against the schema of the loader that will read it, and
 * return the binding a run-ended or asks-settled file holds, as the engine reads it.
 */
function assertLoadable(
  { id, kind, path, document }: Generated,
  target: Target
): OnBinding | undefined {
  const result =
    kind !== 'event'
      ? triggerConfigSchema.safeParse(document)
      : // The plugin reads a binding only inside its configuration, so the binding is checked
        // there. The secret name is the operator's and is not part of what is written.
        githubWebhookSourceConfigSchema.safeParse({
          version: 1,
          webhookSecretEnv: 'WEBHOOK_SECRET',
          host: target.repo.host,
          bindings: [document],
        });
  if (result.success) {
    if (!('on' in result.data)) return undefined;
    const { sourceInstanceId, binding, on } = result.data;
    if (on?.runEnded !== undefined)
      return { file: path, sourceInstanceId, binding, runEnded: on.runEnded };
    if (on?.asksSettled !== undefined)
      return { file: path, sourceInstanceId, binding, asksSettled: on.asksSettled };
    return undefined;
  }
  const reader = kind === 'event' ? 'GitHub source plugin binding' : 'trigger file';
  const issues = result.error.issues
    .map(issue => `${issue.path.join('.')}: ${issue.message}`)
    .join('; ');
  throw new Error(`Binding '${id}' does not generate a valid ${reader} (${issues}).`);
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

interface DeclaredPack {
  key: string;
  copies: Awaited<ReturnType<typeof packCopies>>;
  bindings: Readonly<Record<string, PackBinding>>;
  /** The workflow names a binding may name (`packBindingScope`), as it must spell them. */
  workflowNames: readonly string[];
  /** The pack's workflows as loaded, for what a binding reads of them. */
  workflows: readonly ResolvedWorkflow[];
}

async function findPack(
  cwd: string,
  packKey: string,
  explicitSource: boolean
): Promise<DeclaredPack> {
  const discovered = await loadWorkflows(cwd);
  const workflows = packWorkflows(discovered, packKey, cwd);
  const copies = await packCopies(discovered, liveSourceRoots(cwd), packKey);
  const scope = await packBindingScope(liveSourceRoots(cwd), workflows);
  if (scope === undefined)
    throw new Error(
      [
        `Pack '${packKey}' declares no bindings in its .pack/pack.yaml.`,
        ...copyLines(packKey, copies, cwd, explicitSource),
      ].join('\n')
    );
  return {
    key: packKey,
    copies,
    bindings: scope.bindings,
    workflowNames: scope.names,
    workflows: workflows.map(entry => entry.workflow),
  };
}

function selectIds(pack: DeclaredPack, only: string | undefined): string[] {
  const declared = Object.keys(pack.bindings);
  if (only === undefined) return declared;
  const ids = only.split(',').map(id => id.trim());
  const unknown = ids.filter(id => !Object.hasOwn(pack.bindings, id));
  if (unknown.length > 0)
    throw new Error(
      `--only names ${unknown.map(id => `'${id}'`).join(', ')}, which pack '${pack.key}' does not declare. It declares: ${declared.join(', ')}.`
    );
  return [...new Set(ids)];
}

/** An installed pack's workflow is named `owner/plugin:<name>`; a binding must use that name. */
function workflowNameFor(pack: DeclaredPack, id: string, declared: string): string {
  const name = packWorkflowName(pack.workflowNames, declared);
  if (name === undefined) throw new Error(packBindingWorkflowMissing(pack.key, id, declared));
  return name;
}

/**
 * Which copy of the pack was read, and every other copy in reach with how to choose it.
 * A binding discovered from `--workflow-source` refuses an installed workflow, so with an
 * explicit source the hint for an installed copy drops the flag.
 */
function copyLines(
  packKey: string,
  { loaded, otherCopies }: { loaded: readonly PackCopy[]; otherCopies: readonly PackCopy[] },
  source: string,
  explicitSource: boolean
): string[] {
  const choose = (copy: PackCopy): string =>
    copy.source === 'installed' && explicitSource
      ? `Drop --workflow-source and name '${copy.key}' to use it.`
      : `Name '${copy.key}' to use it.`;
  return [
    ...loaded.map(copy => loadedLine(packKey, copy, source)),
    ...otherCopies.map(copy => `${otherCopyLine(copy, source)} ${choose(copy)}`),
  ];
}

/** A POSIX shell word for a path the operator chose, which may hold spaces or quotes. */
function shellQuote(path: string): string {
  return `'${path.replaceAll("'", `'\\''`)}'`;
}

/** How to register files the engine reads from the triggers directory. */
function triggerAddSteps(files: readonly Generated[], heading: string, starts: string): string[] {
  if (files.length === 0) return [];
  return [
    '',
    `${heading}. Add each to the triggers directory, where it is active at once: it starts its workflow ${starts}. Then list and check them with \`archon trigger check\`; deleting one from the triggers directory turns it off:`,
    ...files.map(
      item =>
        `  archon trigger add ${shellQuote(item.path)}${item.outcome !== undefined ? `  # outcome '${item.outcome}'` : item.option !== undefined ? `  # option '${item.option}'` : ''}`
    ),
  ];
}

function nextSteps(generated: readonly Generated[], target: Target): string[] {
  const lines = [
    ...triggerAddSteps(
      generated.filter(g => g.kind === 'run_ended'),
      'Run-ended bindings',
      'when a run on an item ends with its outcome'
    ),
    ...triggerAddSteps(
      generated.filter(g => g.kind === 'asks_settled'),
      'Asks-settled bindings',
      'when the asks a run left on an item are settled'
    ),
  ];
  const timers = generated.filter(g => g.kind === 'timer');
  const events = generated.filter(g => g.kind === 'event');
  if (timers.length > 0) {
    lines.push(
      '',
      'Timer bindings. Fire each once to check it, then schedule it. `schedule install` uses launchd on macOS, a systemd user timer on Linux and Task Scheduler on Windows; on another host it prints the command to schedule by hand:'
    );
    for (const timer of timers) {
      lines.push(
        `  archon trigger fire --config ${shellQuote(timer.path)}`,
        `  archon trigger schedule install --config ${shellQuote(timer.path)}`
      );
    }
  }
  const fires = generated.filter(g => g.kind === 'fire');
  if (fires.length > 0) {
    lines.push(
      '',
      'Fire-only bindings. Nothing schedules these; a run or an operator starts each with:'
    );
    for (const fire of fires) lines.push(`  archon trigger fire --config ${shellQuote(fire.path)}`);
  }
  if (events.length > 0) {
    lines.push(
      '',
      `Event bindings. Add each file's object to "bindings" in the GitHub source plugin's "config", in the file ARCHON_WEBHOOK_SOURCES names, and start the server with ARCHON_TRIGGER_HOST=${target.hostId}:`
    );
    for (const event of events) lines.push(`  ${event.path}`);
  }
  return lines;
}

/** The flags a run of `pack bindings` left out, each with the value chosen for it. */
type Defaulted = Partial<Record<'host' | 'runAs' | 'cwd' | 'out', string>>;

/**
 * The checkout that holds the current directory, when one of its remotes is `repo`. The
 * bindings launch there, so any other checkout is refused rather than guessed at.
 */
async function currentCheckout(repo: Target['repo']): Promise<string> {
  const here = process.cwd();
  const named = `${repo.host}/${repo.path}`;
  const root = await findRepoRoot(here);
  if (root === null)
    throw new Error(
      `Pass --cwd <checkout of ${named}>: ${here} is not in a git checkout, so the checkout the bindings launch in cannot be chosen for you.`
    );
  try {
    await assertCheckoutRemote(root, `https://${named}`);
  } catch (error) {
    if (!(error instanceof ProjectRegistrationError)) throw error;
    throw new Error(
      `Pass --cwd <checkout of ${named}>: no remote of ${root} points at ${named}, so the checkout the bindings launch in cannot be chosen for you.`,
      { cause: error }
    );
  }
  // Git prints forward slashes on Windows; a launch cwd is written as a native path.
  return resolve(root);
}

/**
 * The target from the flags, with every omitted one defaulted for this machine: the host
 * name, the user `trigger whoami` reports, the checkout of `--repo` around the current
 * directory, and a folder under the Archon home, never in the repository, because the
 * files name this machine's paths and user. An explicit flag always wins.
 */
async function targetFrom(
  packKey: string,
  options: PackBindingsOptions
): Promise<{ target: Target; defaulted: Defaulted }> {
  if (!options.repo) throw new Error(USAGE);
  const repo = parseRepo(options.repo);
  const defaulted: Defaulted = {};
  const absolute = (path: string | undefined): string | undefined =>
    path === undefined ? undefined : resolve(path);

  let hostId = options.host;
  if (hostId === undefined) {
    hostId = defaulted.host = hostname().trim();
    if (!hostId) throw new Error("Pass --host <host-id>: this machine's host name is empty.");
  }
  let cwd = absolute(options.cwd);
  if (cwd === undefined) cwd = defaulted.cwd = await currentCheckout(repo);
  let outDir = absolute(options.out);
  if (outDir === undefined)
    outDir = defaulted.out = join(getArchonHome(), 'bindings', ...repo.path.split('/'));
  let runAsUserId = options.runAs;
  if (runAsUserId === undefined) {
    const host = await createCliWorkflowHost();
    runAsUserId = defaulted.runAs = (await cliRunAsUser(host.records.users)).runAsUserId;
  }
  return {
    target: {
      packKey,
      repo,
      hostId,
      runAsUserId,
      cwd,
      outDir,
      configSource: absolute(options.config),
      discoveryCwd: absolute(options.workflowSource),
    },
    defaulted,
  };
}

/** One line per defaulted flag, with where its value came from. */
function defaultedLines(defaulted: Defaulted): string[] {
  const lines: string[] = [];
  if (defaulted.host !== undefined)
    lines.push(`--host defaulted to ${defaulted.host} (this machine's host name).`);
  if (defaulted.runAs !== undefined)
    lines.push(`--run-as defaulted to ${defaulted.runAs} (your user, as trigger whoami reports).`);
  if (defaulted.cwd !== undefined)
    lines.push(`--cwd defaulted to ${defaulted.cwd} (the checkout of --repo you are in).`);
  if (defaulted.out !== undefined)
    lines.push(`--out defaulted to ${defaulted.out} (under the Archon home).`);
  return lines;
}

/**
 * Check every run-ended file as `archon trigger check` checks it before any is written: a
 * file that fails a run's preflight would fail every item run of its ended workflow once the
 * operator copies it into the triggers directory, and one that never starts or loops is
 * refused with it.
 */
async function assertRunEndedChecks(
  ended: readonly { id: string; check: RunEndedBinding }[]
): Promise<void> {
  if (ended.length === 0) return;
  // The file store has no items, so a run-ended binding can never start anything there.
  if ((await loadStoreSelection()) === 'files')
    throw new FileStoreUnsupportedError(
      `Run-ended bindings (${[...new Set(ended.map(item => item.id))].join(', ')})`
    );
  const found = await runEndedTriggerCheck(
    ended.map(item => item.check),
    // Without the install's codebase records each checkout is its own project: a duplicate
    // of an installed file, or one in another checkout, is left to `archon trigger check`.
    withOneDefinitionsRead({
      loadConfig,
      providers: providerRegistry,
      projectKeyOf: async () => null,
      // The base is the one a start reads: the binding's, else the registered default.
      projectOf: cwd => registeredProjectForPath(cwd, codebaseDb),
    })
  );
  const problems = ended.flatMap(({ id, check }, index) =>
    found[index].map(
      problem => `  Binding '${id}' (outcome '${check.runEnded.outcome}'): ${problem}`
    )
  );
  if (problems.length > 0)
    throw new Error(
      ['Run-ended bindings have problems:', ...problems, 'Nothing was written.'].join('\n')
    );
}

/** The same check for every asks-settled file, as `archon trigger check` checks it. */
async function assertAsksSettledChecks(
  asks: readonly { id: string; check: AsksSettledBinding }[]
): Promise<void> {
  if (asks.length === 0) return;
  // The file store has no items or asks, so an asks-settled binding never starts there.
  if ((await loadStoreSelection()) === 'files')
    throw new FileStoreUnsupportedError(
      `Asks-settled bindings (${asks.map(item => item.id).join(', ')})`
    );
  const found = await asksSettledTriggerCheck(
    asks.map(item => item.check),
    // As for run-ended bindings, a duplicate among installed files is left to `trigger check`.
    withOneDefinitionsRead({
      loadConfig,
      providers: providerRegistry,
      projectKeyOf: async () => null,
      // The base is the one a start reads: the binding's, else the registered default.
      projectOf: cwd => registeredProjectForPath(cwd, codebaseDb),
    })
  );
  const problems = asks.flatMap(({ id, check }, index) =>
    found[index].map(
      problem =>
        `  Binding '${id}'${check.asksSettled.option === undefined ? '' : ` (option '${check.asksSettled.option}')`}: ${problem}`
    )
  );
  if (problems.length > 0)
    throw new Error(
      ['Asks-settled bindings have problems:', ...problems, 'Nothing was written.'].join('\n')
    );
}

/**
 * A sibling reference is written as a file path. A path to a file that is not there would
 * make the run's follow-up start fail later, far from this choice, so it is refused here.
 */
async function assertSiblingFiles(
  id: string,
  binding: PackBinding,
  selected: readonly string[],
  target: Target
): Promise<void> {
  for (const [name, input] of Object.entries(binding.inputs)) {
    if (typeof input === 'string' || !('binding' in input)) continue;
    const path = bindingPath(target, input.binding);
    if (selected.includes(input.binding) || (await exists(path))) continue;
    throw new Error(
      `Binding '${id}' input '${name}' names binding '${input.binding}', which --only leaves out and ${path} does not hold. Add '${input.binding}' to --only.`
    );
  }
}

/**
 * A wake binding's `{ input }` reads a run of its `wake.workflow`, so a name that workflow
 * does not declare would map nothing on every start: refused here, before an event arrives.
 */
function assertWakeInputs(id: string, binding: PackBinding, pack: DeclaredPack): void {
  const problems = packWakeInputProblems(binding, pack.workflows)?.problems ?? [];
  if (problems.length > 0)
    throw new Error(
      [
        'Wake bindings have problems:',
        ...problems.map(problem => `  Binding '${id}': ${problem}`),
        'Nothing was written.',
      ].join('\n')
    );
}

/** Every selected binding, generated and checked before the first file is written. */
async function generateChecked(
  pack: DeclaredPack,
  ids: readonly string[],
  target: Target
): Promise<Generated[]> {
  const generated: Generated[] = [];
  const ended: { id: string; check: RunEndedBinding }[] = [];
  const asks: { id: string; check: AsksSettledBinding }[] = [];
  for (const id of ids) {
    const binding = pack.bindings[id];
    if (binding === undefined) continue;
    await assertSiblingFiles(id, binding, ids, target);
    // An unprovided workflow is refused before its inputs are read, as validate refuses it.
    for (const name of bindingWorkflowNames(binding)) workflowNameFor(pack, id, name);
    assertWakeInputs(id, binding, pack);
    for (const item of generate(id, binding, pack, target)) {
      const check = assertLoadable(item, target);
      if (check !== undefined && 'runEnded' in check) ended.push({ id, check });
      if (check !== undefined && 'asksSettled' in check) asks.push({ id, check });
      generated.push(item);
    }
  }
  await assertRunEndedChecks(ended);
  await assertAsksSettledChecks(asks);
  return generated;
}

async function packBindings(packKey: string, options: PackBindingsOptions): Promise<void> {
  const { target, defaulted } = await targetFrom(packKey, options);
  const { repo } = target;
  // A bad run config path fails here, not at the first start that loads it.
  if (target.configSource !== undefined) await loadWorkflowRunConfigFile(target.configSource);
  const pack = await findPack(
    target.discoveryCwd ?? target.cwd,
    packKey,
    target.discoveryCwd !== undefined
  );
  const generated = await generateChecked(pack, selectIds(pack, options.only), target);
  await checkReplacedFiles(generated, options.force === true);

  await mkdir(target.outDir, { recursive: true });
  for (const item of generated) {
    // `wx` never replaces a file that appeared after the check above.
    await writeFile(item.path, `${JSON.stringify(item.document, null, 2)}\n`, {
      flag: options.force ? 'w' : 'wx',
    });
  }

  if (options.json) {
    await writeJsonLine({
      pack: packKey,
      ...pack.copies,
      defaulted,
      written: generated.map(({ id, kind, path, outcome, option }) => ({
        id,
        kind,
        path,
        ...(outcome === undefined ? {} : { outcome }),
        ...(option === undefined ? {} : { option }),
      })),
    });
    return;
  }
  console.log(
    [
      ...copyLines(
        packKey,
        pack.copies,
        target.discoveryCwd ?? target.cwd,
        target.discoveryCwd !== undefined
      ),
      ...defaultedLines(defaulted),
      `Wrote ${generated.length} binding file${generated.length === 1 ? '' : 's'} for ${repo.host}/${repo.path} to ${target.outDir}. Nothing is registered or scheduled yet.`,
      ...nextSteps(generated, target),
    ].join('\n')
  );
}

const GRAPH_USAGE =
  'Usage: archon pack graph <pack> [--cwd <checkout>] [--workflow-source <dir>] [--json]';

/** The graph as plain lines; `--json` prints the read itself, which is the contract. */
function graphText(graph: PackGraph, source: string, explicitSource: boolean): string {
  const lines = [
    ...copyLines(graph.pack, graph, source, explicitSource),
    `Pack '${graph.pack}': ${String(graph.stages.length)} stage(s)`,
  ];
  for (const stage of graph.stages) {
    const values = stage.outcome?.values.map(v => v.value).join(', ');
    lines.push(`  ${stage.name}${values === undefined ? ' (no outcome)' : `: ${values}`}`);
  }
  lines.push(...groupLines(graph));
  lines.push('', `Arrows: ${String(graph.arrows.length)}`);
  for (const arrow of graph.arrows) lines.push(arrowText(arrow));
  // `stops` counts an arrow to an observing stage as starting no step.
  const nothing = graph.stages.flatMap(stage => {
    const stops =
      stage.asks || stage.waits ? ' (item stops unless it asks or waits)' : ' (item stops)';
    return (stage.outcome?.values ?? [])
      .filter(v => v.stops || (v.startsNothing && !v.ends))
      .map(v => `  ${stage.name}:${v.value}${v.stops ? stops : ''}`);
  });
  if (nothing.length > 0) lines.push('', 'Outcomes that start no step:', ...nothing);
  if (graph.discoveryErrors.length > 0)
    lines.push(
      '',
      'Workflows that failed to load (a stage among them is missing above):',
      ...graph.discoveryErrors.map(e => `  ${e.filename}: ${e.error}`)
    );
  return lines.join('\n');
}

async function packGraph(packKey: string, options: PackBindingsOptions): Promise<void> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const workflowSource =
    options.workflowSource === undefined ? undefined : resolve(options.workflowSource);
  const graph = await readPackGraph(
    cwd,
    packKey,
    {
      loadConfig,
      providers: providerRegistry,
      triggersDirectory: getTriggersPath,
      slotOccupancy: listSlotOccupancy,
      projectKeyOf: launchProjectKey(cwd => registeredProjectKeyForPath(cwd, codebaseDb)),
      projectOf: cwd => registeredProjectForPath(cwd, codebaseDb),
    },
    workflowSource === undefined ? {} : { workflowSource }
  );
  if (options.json) await writeJsonLine(graph);
  else console.log(graphText(graph, workflowSource ?? cwd, workflowSource !== undefined));
}

export async function packCommand(
  subcommand: string | undefined,
  args: readonly string[],
  options: PackBindingsOptions
): Promise<void> {
  const [packKey] = args;
  if (subcommand === 'graph') {
    if (!packKey || args.length !== 1) throw new Error(GRAPH_USAGE);
    await packGraph(packKey, options);
    return;
  }
  if (subcommand !== 'bindings' || !packKey || args.length !== 1) throw new Error(USAGE);
  await packBindings(packKey, options);
}
