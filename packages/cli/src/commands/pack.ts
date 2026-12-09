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
 * Every file goes to `--out`, and every file records which pack, repository and binding it
 * came from (`pack`); an event file holds the plugin's binding under `binding`, which the
 * operator adds to the source plugin's configuration. A timer is scheduled with
 * `archon trigger schedule install`. A run-ended or asks-settled file is read from the
 * triggers directory: `trigger add` registers one. A fire-only file is what a run or an
 * operator passes to `archon trigger fire`. `--apply` brings the triggers directory, `--out`
 * and the installed timers in step with the pack, and names the event bindings it dropped
 * (`pack-apply`).
 *
 * One invalid run-ended or asks-settled file in the triggers directory fails item runs on
 * the whole install, so every such file is checked as `archon trigger check` checks it
 * before anything is written.
 */
import { createHash } from 'node:crypto';
import { access, mkdir, writeFile } from 'node:fs/promises';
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
import { readPackGraph } from '@archon/core/workflows/pack-graph';
import { asksSettledTriggerCheck } from '@archon/core/workflows/asks-settled';
import {
  type AsksSettledBinding,
  getTriggersPath,
  launchProjectKey,
  type OnBinding,
  type RunEndedBinding,
} from '@archon/core/workflows/run-ended';
import { runEndedTriggerCheck } from '@archon/core/workflows/run-ended-checks';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import { providerRegistry } from '@archon/providers';
import { FileStoreUnsupportedError } from '@archon/workflows/file-store';
import {
  type KindedPackBinding,
  kindedPackBinding,
  type PackBinding,
  type PackBindingInput,
  type PackEventBinding,
  runEndedOutcomes,
} from '@archon/workflows/schemas/pack-bindings';
import {
  type PackCopy,
  packCopies,
  type PackGraph,
  bindingWorkflowNames,
  packWorkflowName,
  packWorkflows,
} from '@archon/workflows/pack-graph';
import {
  packBindingScope,
  packBindingWorkflowMissing,
  runEndedBindingProblem,
} from '@archon/workflows/pack-binding-rule';
import { listInstalledPacks, liveSourceRoots } from '@archon/workflows/workflow-source';
import { arrowText, groupLines } from './pack-graph-text';
import { writeJsonLine } from '../utils/stdout';
import { triggerConfigSchema, type TriggerConfig } from '@archon/workflows/schemas/resource-start';
import type { TriggerProvenance } from '@archon/workflows/schemas/trigger-provenance';
import type {
  AsksSettledInputSource,
  RunEndedInputSource,
} from '@archon/workflows/schemas/binding-input-source';
import { loadWorkflows } from './workflow-list';
import { loadedLine, otherCopyLine, refuseInstalledKeyForSourceFolder } from './pack-copies';
import { assertWakeInputs } from './pack-binding-inputs';
import { checkReplacedFiles } from './pack-replaced-files';
import { type Generated, nextSteps } from './pack-next-steps';
import {
  appliedJson,
  assertApplyFlags,
  executePackApply,
  type PackApplyPlan,
  planLines,
  planPackApply,
} from './pack-apply';
import { assertKnownRunAsUser } from './trigger-schedule';
import type { NativeScheduleOptions } from '../triggers/native-schedule';
import { createCliWorkflowHost } from '../utils/workflow-host';
import { writeTriggerFile } from '../triggers/add-trigger-file';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { withOneDefinitionsRead } from '@archon/core/workflows/definition-source';
import {
  defaultedLines,
  eventSelector,
  type PackBindingsOptions,
  type Target,
  targetFrom,
  USAGE,
} from './pack-target';

export type { PackBindingsOptions } from './pack-target';

/** The `pack` provenance of every trigger file a binding is written as (`triggerProvenanceSchema`). */
function provenance(pack: DeclaredPack, target: Target, id: string): TriggerProvenance {
  return {
    key: pack.key,
    repository: `${target.repo.host}/${target.repo.path}`,
    binding: id,
    ...(pack.version === undefined ? {} : { version: pack.version }),
  };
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
    pack: provenance(pack, target, id),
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
  const { workflow, checkout, linked } = kinded.binding.run_ended;
  const workflowName = workflowNameFor(pack, id, workflow);
  return runEndedOutcomes(kinded.binding.run_ended).map(value => {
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
  // A timer and a fire-only binding are the same `trigger fire --binding` file; only the
  // timer carries a schedule.
  const fireConfig = {
    version: 1,
    sourceInstanceId: bindingName(target, id),
    binding: { ...intent, bindingRevision: null },
    pack: provenance(pack, target, id),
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
    case 'event': {
      const { selector, labellers } = eventSelector(kinded.binding.event, target);
      return [
        {
          id,
          kind: kinded.kind,
          path,
          ...(labellers === undefined ? {} : { labellers }),
          // The plugin config is the operator's and its binding schema is strict, so the
          // provenance sits beside the binding, in the file only.
          document: {
            version: 1,
            pack: provenance(pack, target, id),
            binding: {
              ...intent,
              selector,
              inputMapping: fields,
              ...(kinded.binding.item ? { item: kinded.binding.item } : {}),
              ...wakeDocument(kinded.binding.wake, pack, id, waitInput, fromRun),
              ...(kinded.binding.checkout ? { checkout: kinded.binding.checkout } : {}),
            },
          },
        },
      ];
    }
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
      : // The plugin reads a binding only inside its configuration, so the file's binding is
        // checked there. The secret name is the operator's and is not part of what is written.
        githubWebhookSourceConfigSchema.safeParse({
          version: 1,
          webhookSecretEnv: 'WEBHOOK_SECRET',
          host: target.repo.host,
          bindings: [(document as { binding: unknown }).binding],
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

/**
 * The config every read of `pack bindings` uses. It writes files only where it is told to,
 * so a missing ~/.archon/config.yaml stays missing, also under `--dry-run`.
 */
function readConfig(cwd?: string) {
  return loadConfig(cwd, { readOnly: true });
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
  /** The installed copy's commit; undefined for a pack read from a folder. */
  version?: string;
}

/**
 * The commit of the installed copy the bindings were read from. A folder copy (project,
 * global, bundled, or `--workflow-source`) has no recorded commit, and more than one loaded
 * copy names no single one.
 */
async function installedVersion(
  cwd: string,
  loaded: readonly PackCopy[]
): Promise<string | undefined> {
  const [copy, ...others] = loaded;
  if (copy === undefined || others.length > 0 || copy.source !== 'installed') return undefined;
  const { packs } = await listInstalledPacks(liveSourceRoots(cwd).installed);
  return packs.find(pack => pack.key === copy.key)?.record?.commit;
}

async function findPack(
  cwd: string,
  packKey: string,
  explicitSource: boolean
): Promise<DeclaredPack> {
  const discovered = await loadWorkflows(cwd, readConfig);
  const workflows = packWorkflows(discovered, packKey, cwd);
  const copies = await packCopies(discovered, liveSourceRoots(cwd), packKey);
  if (explicitSource) await refuseInstalledKeyForSourceFolder(cwd, packKey, copies, discovered);
  // A pack that declares no bindings has an empty set: what an apply brings the files to.
  const scope = await packBindingScope(liveSourceRoots(cwd), workflows);
  const version = await installedVersion(cwd, copies.loaded);
  return {
    key: packKey,
    copies,
    bindings: scope?.bindings ?? {},
    workflowNames: scope?.names ?? [],
    workflows: workflows.map(entry => entry.workflow),
    ...(version === undefined ? {} : { version }),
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
      loadConfig: readConfig,
      providers: providerRegistry,
      projectKeyOf: async () => null,
      // The base is the one a start reads: the binding's, else the registered default.
      projectOf: cwd => registeredProjectForPath(cwd, codebaseDb),
    })
  );
  const problems = ended.flatMap(({ id, check }, index) =>
    found[index].map(problem => `  ${runEndedBindingProblem(id, check.runEnded.outcome, problem)}`)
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
      loadConfig: readConfig,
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
 * Every selected binding, generated and checked before the first file is written. Without
 * `checkRuns`, as in a dry run, the run-ended and asks-settled checks are left out: they read
 * the install's projects from its database, and opening it can create or migrate it.
 */
async function generateChecked(
  pack: DeclaredPack,
  ids: readonly string[],
  target: Target,
  checkRuns: boolean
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
    assertWakeInputs(id, binding, pack.workflows);
    for (const item of generate(id, binding, pack, target)) {
      const check = assertLoadable(item, target);
      if (check !== undefined && 'runEnded' in check) ended.push({ id, check });
      if (check !== undefined && 'asksSettled' in check) asks.push({ id, check });
      generated.push(item);
    }
  }
  if (checkRuns) {
    await assertRunEndedChecks(ended);
    await assertAsksSettledChecks(asks);
  }
  return generated;
}

function fileText(document: unknown): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}

/** Write every file to `--out`, refusing any that exists unless `replace`. */
async function writeGenerated(
  generated: readonly Generated[],
  outDir: string,
  replace: boolean
): Promise<void> {
  await checkReplacedFiles(generated, replace);
  await mkdir(outDir, { recursive: true });
  for (const item of generated) {
    // `wx` never replaces a file that appeared after the check above.
    await writeFile(item.path, fileText(item.document), { flag: replace ? 'w' : 'wx' });
  }
}

/**
 * Carry out an apply's plan: write only the `--out` files it adds, replaces or takes over,
 * each renamed into place, since a timer may read its file at any tick, then the rest.
 */
async function applyPlan(
  plan: PackApplyPlan,
  schedules: NativeScheduleOptions,
  knownRunAsUser: (config: TriggerConfig) => Promise<void>
): Promise<void> {
  const { add, replace, takeOver } = plan.out.plan;
  const written = [...add, ...replace, ...takeOver];
  await checkReplacedFiles(written, true);
  await mkdir(plan.out.directory, { recursive: true });
  for (const item of written) await writeTriggerFile(item.path, fileText(item.document));
  await executePackApply(plan, schedules, knownRunAsUser);
}

/** The line saying what was written, and applied when `--apply` was given. */
function writtenLine(
  count: number,
  target: Target,
  plan: PackApplyPlan | undefined,
  dryRun: boolean
): string {
  const files = `${count} binding file${count === 1 ? '' : 's'} for ${target.repo.host}/${target.repo.path}`;
  if (plan === undefined)
    return `Wrote ${files} to ${target.outDir}. Nothing is registered or scheduled yet.`;
  const triggers = plan.triggers.directory;
  return dryRun
    ? `Dry run: would write ${files} to ${target.outDir}, apply its run-ended and asks-settled files to ${triggers}, and bring ${target.outDir} and its timers in step. Nothing was written or scheduled:`
    : `Wrote ${files} to ${target.outDir}, applied its run-ended and asks-settled files to ${triggers}, and brought ${target.outDir} and its timers in step:`;
}

async function packBindings(
  packKey: string,
  options: PackBindingsOptions,
  schedules: NativeScheduleOptions
): Promise<void> {
  assertApplyFlags(options);
  const { target, defaulted } = await targetFrom(packKey, options);
  const { repo } = target;
  // A bad run config path fails here, not at the first start that loads it.
  if (target.configSource !== undefined) await loadWorkflowRunConfigFile(target.configSource);
  const source = target.discoveryCwd ?? target.cwd;
  const explicitSource = target.discoveryCwd !== undefined;
  const pack = await findPack(source, packKey, explicitSource);
  // Writing nothing is a mistake, but applying nothing retires every binding the pack dropped.
  if (Object.keys(pack.bindings).length === 0 && !options.apply)
    throw new Error(
      [
        `Pack '${packKey}' declares no bindings in its .pack/pack.yaml.`,
        ...copyLines(packKey, pack.copies, source, explicitSource),
      ].join('\n')
    );
  const dryRun = options.dryRun === true;
  const generated = await generateChecked(pack, selectIds(pack, options.only), target, !dryRun);
  const limited = generated.filter(item => item.labellers !== undefined);
  if (target.labellers !== undefined && limited.length === 0)
    throw new Error(
      `--labellers limits who may start a binding by adding a label, but none of the bindings written (${[...new Set(generated.map(item => item.id))].join(', ')}) is started by a label. Nothing was written.`
    );

  // The host is opened only when a timer is installed: its binding's user must be known.
  let host: Promise<WorkflowHost> | undefined;
  const knownRunAsUser = async (config: TriggerConfig) =>
    assertKnownRunAsUser(await (host ??= createCliWorkflowHost()), config);
  const plan = options.apply
    ? await planPackApply(
        generated,
        { key: pack.key, repository: `${repo.host}/${repo.path}` },
        { force: options.force === true, scheduleNew: options.schedule === true },
        { triggers: getTriggersPath(), out: target.outDir },
        schedules,
        // A dry run opens no user store, which could create the install's database.
        dryRun ? undefined : knownRunAsUser
      )
    : undefined;
  if (plan !== undefined) {
    if (!dryRun) await applyPlan(plan, schedules, knownRunAsUser);
  } else await writeGenerated(generated, target.outDir, options.force === true);

  if (options.json) {
    await writeJsonLine({
      pack: packKey,
      ...pack.copies,
      defaulted,
      written: (dryRun ? [] : generated).map(({ id, kind, path, outcome, option, labellers }) => ({
        id,
        kind,
        path,
        ...(outcome === undefined ? {} : { outcome }),
        ...(option === undefined ? {} : { option }),
        ...(labellers === undefined ? {} : { labellers }),
      })),
      ...(plan === undefined ? {} : { applied: appliedJson(plan, dryRun) }),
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
      writtenLine(generated.length, target, plan, dryRun),
      ...(plan === undefined ? [] : planLines(plan, dryRun)),
      ...(dryRun &&
      generated.some(item => item.kind === 'run_ended' || item.kind === 'asks_settled')
        ? [
            '  run-ended and asks-settled checks skipped: they read the install database, which a dry run does not open. The apply runs them before it writes anything.',
          ]
        : []),
      ...(target.labellers === undefined
        ? []
        : [
            // Says what was added, not who can start: the pack's own predicates still apply.
            `Added label.actor.login in [${target.labellers.join(', ')}] to the selector of ${limited.map(item => item.id).join(', ')}, beside its own predicates: a label anyone not listed adds starts nothing.`,
          ]),
      ...nextSteps(generated, target, plan !== undefined),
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

/** `schedules` is the scheduler `bindings --apply` reads and changes; by default this host's. */
export async function packCommand(
  subcommand: string | undefined,
  args: readonly string[],
  options: PackBindingsOptions,
  schedules: NativeScheduleOptions = {}
): Promise<void> {
  const [packKey] = args;
  if (subcommand === 'graph') {
    if (!packKey || args.length !== 1) throw new Error(GRAPH_USAGE);
    await packGraph(packKey, options);
    return;
  }
  if (subcommand !== 'bindings' || !packKey || args.length !== 1) throw new Error(USAGE);
  await packBindings(packKey, options, schedules);
}
