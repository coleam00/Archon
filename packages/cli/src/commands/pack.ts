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
 * came from (`pack`) and a digest of what the pack wrote. An event file holds the plugin's
 * binding under `binding` and what `--labellers` chose under `settings`, and `archon event add`
 * registers it. A timer is scheduled with
 * `archon trigger schedule install`. A run-ended or asks-settled file is read from the
 * triggers directory: `trigger add` registers one. A fire-only file is what a run or an
 * operator passes to `archon trigger fire`; it is registered too, so `archon event list` shows
 * the command that fires it, and `archon item order` finds one with `order`. `--apply` brings the
 * triggers directory, the owned event files, `--out` and the installed timers in step with the
 * pack, and keeps off what the operator turned off (`pack-apply`).
 *
 * A run-ended or asks-settled file with a problem refuses its own starts once it is in the
 * triggers directory, so every such file is checked as `archon trigger check` checks it
 * before anything is written.
 */
import { createHash } from 'node:crypto';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import {
  defaultGithubSource,
  githubSourceBinding,
  githubWebhookSourceConfigSchema,
} from '@archon/adapters/forge/github/source-config';
import { problemsText } from '@archon/core/workflows/config-problems';
import type { ConfiguredBinding } from '@archon/workflows/webhook-source-plugin';
import { loadConfig } from '@archon/core/config/config-loader';
import { loadWorkflowRunConfigFile } from '@archon/core/config/run-config';
import { knownUserIn } from '@archon/core/workflows/binding-acceptance';
import {
  registeredProjectForPath,
  registeredProjectKeyForPath,
} from '@archon/core/services/codebase-checkout-resolver';
import { readPackGraph } from '@archon/core/workflows/pack-graph';
import {
  getTriggersPath,
  launchProjectKey,
  type OnBinding,
} from '@archon/core/workflows/run-ended';
import { onBindingOf } from '@archon/core/workflows/trigger-files';
import {
  findWorkflowLoadError,
  type ResolvedWorkflow,
  type WorkflowLoadError,
} from '@archon/workflows/schemas/workflow';
import {
  asksSettledOptions,
  type KindedPackBinding,
  kindedPackBinding,
  type PackBinding,
  type PackBindingInput,
  type PackEventBinding,
  type PackFireBinding,
  runEndedOutcomes,
} from '@archon/workflows/schemas/pack-bindings';
import {
  type PackCopy,
  packCopies,
  type PackGraph,
  PackNotFoundError,
  bindingWorkflowNames,
  packWorkflowName,
  packWorkflows,
} from '@archon/workflows/pack-graph';
import { packBindingScope, packBindingWorkflowMissing } from '@archon/workflows/pack-binding-rule';
import {
  DEFAULT_WORKFLOW_SOURCE_CONFIG,
  explicitSourceRoots,
  listInstalledPacks,
  liveSourceRoots,
  looseFilesOfPack,
} from '@archon/workflows/workflow-source';
import { arrowText, groupLines, roleLines } from './pack-graph-text';
import { createCliCommandHost, createCliGithubDeps } from '../utils/command-host';
import { writeJsonLine } from '../utils/stdout';
import { triggerConfigSchema } from '@archon/workflows/schemas/resource-start';
import type { TriggerProvenance } from '@archon/workflows/schemas/trigger-provenance';
import type {
  AsksSettledInputSource,
  RunEndedInputSource,
} from '@archon/workflows/schemas/binding-input-source';
import { loadWorkflows } from './workflow-list';
import { loadedLine, otherCopyLine, refuseInstalledKeyForSourceFolder } from './pack-copies';
import { assertWakeInputs } from './pack-binding-inputs';
import { writeGenerated } from './pack-replaced-files';
import { assertRunChecks, assertRunChecksSupported } from './pack-run-checks';
import { generatedDigest, generatedPart, isLabelBinding } from './pack-generated';
import { type Generated, nextSteps } from './pack-next-steps';
import {
  appliedJson,
  applyPack,
  assertApplyFlags,
  leftOut,
  type PackApplyPlan,
  planLines,
} from './pack-apply';
import { installedTimers } from '../triggers/installed-timers';
import type { NativeScheduleOptions } from '../triggers/native-schedule';
import { refused } from '../utils/print-refusal';
import { defaultedLines, type PackBindingsOptions, type Target, targetFrom } from './pack-target';
import { WrongUse } from '../utils/wrong-use';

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
    const { workflow, settled, checkout } = kinded.binding.asks_settled;
    const workflowName = workflowNameFor(pack, id, workflow);
    return asksSettledOptions(kinded.binding.asks_settled).map(value => {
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

/** The file of a fire-only binding: `config`, with the item it maps and the orders it takes. */
function fireOnlyFile(
  id: string,
  path: string,
  { item, order }: PackFireBinding,
  config: Record<string, unknown>
): Generated {
  const document = { ...config, ...(item ? { item } : {}), ...(order ? { order } : {}) };
  return { id, kind: 'fire', path, document, ...(order ? { order: true } : {}) };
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
      return [fireOnlyFile(id, path, kinded.binding, fireConfig)];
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
            version: 1,
            pack: provenance(pack, target, id),
            binding: {
              ...intent,
              selector: { ...kinded.binding.event, repository: target.repo },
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

/**
 * The document with the digest of what the pack generated in it (`triggerProvenanceSchema`).
 */
function recorded(item: Generated): Generated {
  const { kind, document } = item;
  const digest = generatedDigest(generatedPart(document, kind === 'event' ? 'event' : 'trigger'));
  return {
    ...item,
    document: {
      ...document,
      pack: { ...(document.pack as TriggerProvenance), digest },
    },
  };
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
  const refuse = (reader: string, issues: string): never => {
    throw new Error(`Binding '${id}' does not generate a valid ${reader} (${issues}).`);
  };
  if (kind === 'event') {
    const checked = githubSourceBinding(document as unknown as ConfiguredBinding);
    const problems = [
      ...('refused' in checked
        ? checked.refused.map(({ path, message }) => `${path}: ${message}`)
        : []),
      // The plugin takes a binding on another forge host and never sees an event for it.
      ...(githubWebhookSourceConfigSchema.shape.host.safeParse(target.repo.host).success
        ? []
        : [`the source plugin reads no events from ${target.repo.host}`]),
    ];
    if (problems.length > 0) refuse('GitHub source plugin binding', problems.join('; '));
    return undefined;
  }
  const result = triggerConfigSchema.safeParse(document);
  if (!result.success) return refuse('trigger file', problemsText(result.error));
  return onBindingOf(path, result.data);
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
  /** Why a workflow file in the pack's folder is not one of its workflows (`looseFilesOfPack`). */
  looseFiles: readonly string[];
  /** What discovery could not load: why a workflow a binding names is not there. */
  loadErrors: readonly WorkflowLoadError[];
  /** The installed copy's commit; undefined for a pack read or installed from a folder. */
  version?: string;
}

/**
 * The commit of the installed copy the bindings were read from. A folder copy (project,
 * global, bundled, or `--workflow-source`) and a pack installed from a folder have no recorded
 * commit, and more than one loaded copy names no single one.
 */
async function installedVersion(
  cwd: string,
  loaded: readonly PackCopy[]
): Promise<string | undefined> {
  const [copy, ...others] = loaded;
  if (copy === undefined || others.length > 0 || copy.source !== 'installed') return undefined;
  const { packs } = await listInstalledPacks(
    liveSourceRoots(cwd, DEFAULT_WORKFLOW_SOURCE_CONFIG).installed
  );
  const record = packs.find(pack => pack.key === copy.key)?.record;
  return record && 'commit' in record ? record.commit : undefined;
}

async function findPack(
  cwd: string,
  packKey: string,
  explicitSource: boolean
): Promise<DeclaredPack> {
  const explicit = explicitSource ? await explicitSourceRoots(cwd, loadConfig) : undefined;
  const discovered = await loadWorkflows(cwd, loadConfig, explicit);
  const roots = explicit ?? liveSourceRoots(cwd, DEFAULT_WORKFLOW_SOURCE_CONFIG);
  const looseFiles = await looseFilesOfPack(roots, packKey);
  const workflows = packWorkflows(discovered, packKey, cwd, looseFiles);
  const copies = await packCopies(discovered, roots, packKey);
  if (explicitSource) await refuseInstalledKeyForSourceFolder(cwd, packKey, copies, discovered);
  // A pack that declares no bindings has an empty set: what an apply brings the files to.
  const scope = await packBindingScope(roots, workflows);
  const version = await installedVersion(cwd, copies.loaded);
  return {
    key: packKey,
    copies,
    bindings: scope?.bindings ?? {},
    workflowNames: scope?.names ?? [],
    workflows: workflows.map(entry => entry.workflow),
    looseFiles,
    loadErrors: discovered.errors,
    ...(version === undefined ? {} : { version }),
  };
}

function selectIds(pack: DeclaredPack, only: string | undefined): string[] {
  const declared = Object.keys(pack.bindings);
  if (only === undefined) return declared;
  const ids = only.split(',').map(id => id.trim());
  const unknown = ids.filter(id => !Object.hasOwn(pack.bindings, id));
  if (unknown.length > 0)
    throw refused('pack bindings', {
      code: 'unknown_binding',
      message: `--only names ${unknown.map(id => `'${id}'`).join(', ')}, which pack '${pack.key}' does not declare. It declares: ${declared.join(', ')}.`,
    });
  return [...new Set(ids)];
}

/**
 * An installed pack's workflow is named `owner/plugin:<name>`; a binding must use that name.
 * The refusal of a name the pack lacks carries the load error of the workflow, if it has one.
 */
function workflowNameFor(pack: DeclaredPack, id: string, declared: string): string {
  const name = packWorkflowName(pack.workflowNames, declared);
  if (name !== undefined) return name;
  const loadError = findWorkflowLoadError(pack.loadErrors, declared);
  throw new Error(
    [
      packBindingWorkflowMissing(pack.key, id, declared),
      ...(loadError === undefined ? [] : [loadError.error]),
      ...pack.looseFiles,
    ].join('\n')
  );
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
 * Every selected binding, generated and checked before the first file is written. A file
 * store refuses run-ended and asks-settled files always. Without `checkRuns`, as in a dry
 * run, their other checks are left out, and `runChecksSkipped` says so: they read the
 * install's projects from its database, and opening it can create or migrate it.
 */
async function generateChecked(
  pack: DeclaredPack,
  ids: readonly string[],
  target: Target,
  { checkRuns }: { checkRuns: boolean }
): Promise<{ generated: Generated[]; runChecksSkipped: boolean }> {
  const generated: Generated[] = [];
  const checks: { id: string; check: OnBinding }[] = [];
  for (const id of ids) {
    const binding = pack.bindings[id];
    if (binding === undefined) continue;
    await assertSiblingFiles(id, binding, ids, target);
    // An unprovided workflow is refused before its inputs are read, as validate refuses it.
    for (const name of bindingWorkflowNames(binding)) workflowNameFor(pack, id, name);
    assertWakeInputs(id, binding, pack.workflows);
    for (const item of generate(id, binding, pack, target)) {
      const check = assertLoadable(item, target);
      if (check !== undefined) checks.push({ id, check });
      generated.push(recorded(item));
    }
  }
  await assertRunChecksSupported(checks);
  if (checkRuns) await assertRunChecks(checks);
  return { generated, runChecksSkipped: !checkRuns && checks.length > 0 };
}

/** The label bindings `--labellers` limits; none without the flag. */
function limitedBy(target: Target, generated: readonly Generated[]): Generated[] {
  return target.labellers === undefined
    ? []
    : generated.filter(({ document }) => isLabelBinding(document.binding));
}

/** What `--labellers` set, not who can start: the pack's own predicates still apply. */
function labellerLines(target: Target, limited: readonly Generated[]): string[] {
  if (target.labellers === undefined || limited.length === 0) return [];
  return [
    `Set labellers to ${target.labellers.join(', ')} on ${limited.map(item => item.id).join(', ')}, beside its own predicates: a label anyone not listed adds starts nothing.`,
  ];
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
  const registered = `its run-ended, asks-settled and fire-only files to ${plan.triggers.directory} and its event bindings to ${plan.events.directory}`;
  return dryRun
    ? `Dry run: would write ${files} to ${target.outDir}, apply ${registered}, and bring ${target.outDir} and its timers in step. Nothing was written, registered or scheduled:`
    : `Wrote ${files} to ${target.outDir}, applied ${registered}, and brought ${target.outDir} and its timers in step:`;
}

/** Without those the apply leaves out: each one's own line says what it would take. */
function runningOf(generated: readonly Generated[], plan: PackApplyPlan | undefined): Generated[] {
  const off = new Set(plan === undefined ? [] : leftOut(plan).map(({ file }) => file));
  return generated.filter(({ path }) => !off.has(path));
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
    throw refused('pack bindings', {
      code: 'no_bindings',
      message: [
        `Pack '${packKey}' declares no bindings in its .pack/pack.yaml.`,
        ...copyLines(packKey, pack.copies, source, explicitSource),
      ].join('\n'),
    });
  const dryRun = options.dryRun === true;
  const { generated, runChecksSkipped } = await generateChecked(
    pack,
    selectIds(pack, options.only),
    target,
    { checkRuns: !dryRun }
  );
  const limited = limitedBy(target, generated);
  if (target.labellers !== undefined && limited.length === 0)
    throw new Error(
      `--labellers limits who may start a binding by adding a label, but none of the bindings written (${[...new Set(generated.map(item => item.id))].join(', ')}) is started by a label. Nothing was written.`
    );

  const plan = options.apply
    ? await applyPack(
        {
          generated,
          scope: { key: pack.key, repository: `${repo.host}/${repo.path}` },
          cwd: target.cwd,
          outDir: target.outDir,
          force: options.force === true,
          scheduleNew: options.schedule === true,
          dryRun,
          runChecksSkipped,
          labellers: target.labellers,
          source: options.source,
          defaultSource: defaultGithubSource,
        },
        schedules
      )
    : undefined;
  if (plan === undefined) await writeGenerated(generated, target, limited, options.force === true);
  // A file someone edited is kept, so it was not written.
  const kept = new Set(plan?.out.edits.map(({ file }) => file));
  const written = generated.filter(({ path }) => !kept.has(path));
  const running = runningOf(generated, plan);

  if (options.json) {
    await writeJsonLine({
      pack: packKey,
      ...pack.copies,
      defaulted,
      written: (dryRun ? [] : written).map(item => ({
        id: item.id,
        kind: item.kind,
        path: item.path,
        ...(item.outcome === undefined ? {} : { outcome: item.outcome }),
        ...(item.option === undefined ? {} : { option: item.option }),
        ...(limited.includes(item) ? { labellers: target.labellers } : {}),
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
      writtenLine(written.length, target, plan, dryRun),
      ...(plan === undefined ? [] : planLines(plan)),
      ...labellerLines(
        target,
        limited.filter(item => running.includes(item))
      ),
      ...nextSteps(running, target, plan !== undefined),
    ].join('\n')
  );
}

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
  lines.push(...roleLines(graph));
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
  if (graph.unreadTriggerFiles.length > 0)
    lines.push(
      '',
      'Trigger files that do not read (each starts nothing; an arrow among them may be missing above):',
      ...graph.unreadTriggerFiles.flatMap(f => [`  ${f.file}: ${f.reason}`, `    fix: ${f.fix}`])
    );
  return lines.join('\n');
}

async function packGraph(
  packKey: string,
  options: PackBindingsOptions,
  schedules: NativeScheduleOptions
): Promise<void> {
  const { cwd = process.cwd(), workflowSource } = options;
  const { deps, records } = await createCliCommandHost();
  const graph = await readPackGraph(
    cwd,
    packKey,
    {
      loadConfig: deps.loadConfig,
      providers: deps.providers,
      getUserAiPrefs: deps.getUserAiPrefs,
      triggersDirectory: getTriggersPath,
      timerFiles: async () =>
        (await installedTimers(schedules)).flatMap(({ configPath }) => configPath ?? []),
      projectKeyOf: launchProjectKey(cwd => registeredProjectKeyForPath(cwd, records.codebases)),
      projectOf: cwd => registeredProjectForPath(cwd, records.codebases),
      isKnownUser: knownUserIn(records.users),
      githubDeps: createCliGithubDeps,
    },
    workflowSource === undefined ? {} : { workflowSource }
  );
  if (options.json) await writeJsonLine(graph);
  else console.log(graphText(graph, workflowSource ?? cwd, workflowSource !== undefined));
}

/** `schedules` is the scheduler `graph` reads and `bindings --apply` also changes; by default this host's. */
export async function packCommand(
  subcommand: string | undefined,
  args: readonly string[],
  options: PackBindingsOptions,
  schedules: NativeScheduleOptions = {}
): Promise<void> {
  const [packKey] = args;
  const graph = subcommand === 'graph';
  if ((!graph && subcommand !== 'bindings') || !packKey || args.length !== 1) throw new WrongUse();
  try {
    if (graph) await packGraph(packKey, options, schedules);
    else await packBindings(packKey, options, schedules);
  } catch (error) {
    if (!(error instanceof PackNotFoundError)) throw error;
    const refusal = { code: 'unknown_pack', message: error.message } as const;
    throw refused(graph ? 'pack graph' : 'pack bindings', refusal);
  }
}
