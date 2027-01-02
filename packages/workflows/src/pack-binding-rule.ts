/**
 * The rules a binding follows wherever it is read, each refused with one message:
 * - a pack's binding may name only a workflow the pack's `archon-plugin.json` lists as an
 *   entrypoint, or any of its stages when it has none (`bindableNames`: `archon pack
 *   bindings`; `archon validate workflows` checks it only for a pack with a manifest);
 * - a binding may not start, on the same item, the workflow whose end or failure fires it
 *   (`selfStartRefusal`: `archon pack bindings` and `archon trigger check` through core's
 *   trigger checks, `archon validate workflows` through `packBindingRefusals`, for every pack).
 */
import { join } from 'path';
import * as archonPaths from '@archon/paths';
import { PLUGIN_MANIFEST_FILE, type WorkflowPackManifest } from '@archon/plugin-manifest';
import {
  bindingWorkflowNames,
  declaringPack,
  packWorkflowName,
  qualifiedPackWorkflowName,
} from './pack-graph';
import { loadPackDeclaration, PackSettingsError } from './pack-settings';
import { kindedPackBinding, type PackBinding, runEndedOutcomes } from './schemas/pack-bindings';
import {
  findWorkflowLoadError,
  type WorkflowLoadError,
  type WorkflowWithSource,
} from './schemas/workflow';
import {
  packDirectory,
  readWorkflowPackManifest,
  type WorkflowSourceRoots,
} from './workflow-source';
import { readScopePacks } from './workflow-discovery/pack-layout';
import { liveFiles } from './workflow-discovery/files';

/** The workflows of a pack its bindings may name, and those they could name had they loaded. */
export interface BindableWorkflows {
  names: readonly string[];
  /** Listed as an entrypoint in the pack's manifest, with no workflow of that name loaded. */
  unloaded: readonly string[];
  /** What discovery could not load: why a workflow a binding names is not there. */
  loadErrors: readonly WorkflowLoadError[];
}

/**
 * A pack's bindings and the names they may name, both from the copy that declares the
 * bindings: the entrypoints its directory's `archon-plugin.json` lists, or every stage of the
 * pack when there is no workflow-pack manifest. Discovery reads a pack folder's every
 * workflow while an installed copy holds only its entrypoints, so this is what makes a folder
 * refuse what an installed copy refuses. An entrypoint whose manifest key differs from its
 * YAML `name:` is not found from a folder, so it is `unloaded`. Undefined when no copy
 * declares bindings; throws when the manifest cannot be read.
 */
export async function packBindingScope(
  roots: WorkflowSourceRoots,
  workflows: readonly WorkflowWithSource[],
  loadErrors: readonly WorkflowLoadError[]
): Promise<({ bindings: Readonly<Record<string, PackBinding>> } & BindableWorkflows) | undefined> {
  const pack = declaringPack(workflows);
  if (pack?.bindings === undefined) return undefined;
  const all = workflows.map(entry => entry.workflow.name);
  const dir = await packDirectory(roots, pack);
  const manifest = dir === null ? undefined : await readWorkflowPackManifest(dir);
  const listed =
    manifest && Object.keys(manifest.entrypoints).map(key => qualifiedPackWorkflowName(all, key));
  return {
    bindings: pack.bindings,
    names: bindableNames(
      listed?.filter(name => all.includes(name)),
      all
    ),
    unloaded: listed?.filter(name => !all.includes(name)) ?? [],
    loadErrors,
  };
}

/**
 * What a pack's bindings may name: what its workflow-pack manifest lists, or every stage of
 * the pack when it has none.
 */
function bindableNames(
  listed: readonly string[] | undefined,
  stages: readonly string[]
): readonly string[] {
  return listed ?? stages;
}

/**
 * The pack directories a project or source `root` holds, as discovery reads them: `root`
 * itself, when it is a pack folder, and each pack under its workflow folder, keyed by its
 * folder name.
 */
export async function rootPackDirs(root: string): Promise<{ dir: string; key?: string }[]> {
  const [workflowFolder] = archonPaths.getWorkflowFolderSearchPaths();
  const { packs } = await readScopePacks(liveFiles, join(root, workflowFolder));
  return [{ dir: root }, ...packs.map(pack => ({ dir: pack.path, key: pack.name }))];
}

/** A refusal of a pack binding, with how to fix it. */
export interface PackBindingRefusal {
  message: string;
  hint: string;
}

const UNREADABLE_HINT = "Fix it first: until it reads, the pack's bindings cannot be checked.";

/** How to fix a binding to a workflow the pack does not provide. */
const UNPROVIDED_BINDING_HINT = `A pack copy dispatches only the entrypoints its ${PLUGIN_MANIFEST_FILE} lists: bind one of them, or list this workflow there.`;

const SELF_START_HINT =
  'Start another stage, or add `run_ended.linked` when the stage should start on the linked items: a same-item self-start restarts the workflow on every such end.';

/**
 * What `packBindingRefusals` finds of one pack: the refusals of its bindings, or why its
 * manifest does not read, which leaves the bindings unchecked.
 */
export type PackBindingFindings =
  { key: string; refusals: PackBindingRefusal[] } | { key: string; unreadable: PackBindingRefusal };

/**
 * The refusals of the bindings `dir`'s `.pack/pack.yaml` declares, under `key` or the
 * manifest name. With a workflow-pack manifest: each workflow it does not list as an
 * entrypoint (whether a listed workflow loaded is not this rule's business). In every pack:
 * each run-ended binding that starts the workflow whose end fires it, with names resolved
 * against the manifest's entrypoints or, without one, `stages`, the names of the workflows
 * discovery loaded from `dir`'s pack. Undefined when `dir` is no pack or has no valid
 * declaration (an invalid one is a load error of every workflow of the pack). A manifest that
 * cannot be read or is invalid is `unreadable`, under `key` or `dir`.
 */
export async function packBindingRefusals(
  dir: string,
  stages: readonly string[],
  key?: string
): Promise<PackBindingFindings | undefined> {
  let manifest: WorkflowPackManifest | undefined;
  try {
    manifest = await readWorkflowPackManifest(dir);
  } catch (error) {
    const { message } = error as Error;
    return { key: key ?? dir, unreadable: { message, hint: UNREADABLE_HINT } };
  }
  const entrypoints = manifest && Object.keys(manifest.entrypoints);
  const packKey = key ?? manifest?.name;
  // Without a manifest the pack is what discovery loaded from `dir`: a directory with
  // neither is no pack.
  if (packKey === undefined || (manifest === undefined && stages.length === 0)) return undefined;
  let bindings: Readonly<Record<string, PackBinding>>;
  try {
    bindings = (await loadPackDeclaration(dir, '.')).bindings ?? {};
  } catch (error) {
    if (error instanceof PackSettingsError) return undefined;
    throw error;
  }
  // `unloaded` and `loadErrors` stay empty: whether a workflow loaded is discovery's to report.
  const unprovided =
    entrypoints === undefined
      ? []
      : Object.entries(bindings).flatMap(([id, binding]) =>
          bindingNameProblems(packKey, id, bindingWorkflowNames(binding), {
            names: entrypoints,
            unloaded: [],
            loadErrors: [],
          })
        );
  return {
    key: packKey,
    refusals: [
      ...unprovided.map(message => ({ message, hint: UNPROVIDED_BINDING_HINT })),
      ...selfStartRefusals(bindings, bindableNames(entrypoints, stages)).map(message => ({
        message,
        hint: SELF_START_HINT,
      })),
    ],
  };
}

/**
 * The self-start refusal of each run-ended binding, one per outcome, with the names resolved
 * as `archon pack bindings` resolves them. A name the pack does not provide is the
 * entrypoint rule's refusal, so it is skipped here.
 */
function selfStartRefusals(
  bindings: Readonly<Record<string, PackBinding>>,
  names: readonly string[]
): string[] {
  return Object.entries(bindings).flatMap(([id, binding]) => {
    const kinded = kindedPackBinding(binding);
    if (kinded.kind !== 'run_ended') return [];
    const { workflow, linked } = kinded.binding.run_ended;
    const fired = packWorkflowName(names, workflow);
    const started = packWorkflowName(names, binding.workflow);
    if (fired === undefined || started === undefined) return [];
    return runEndedOutcomes(kinded.binding.run_ended).flatMap(value => {
      const refusal = selfStartRefusal(fired, started, {
        kind: 'run_ended',
        outcome: value,
        linked: linked !== undefined,
      });
      return refusal === undefined ? [] : [runEndedBindingProblem(id, value, refusal)];
    });
  });
}

/**
 * Why binding `id` cannot name each workflow of `declared` that is not in `names`, one message
 * per workflow, with its load error when it has one. Those the pack does not provide come
 * first: another name is the only fix.
 */
export function bindingNameProblems(
  packKey: string,
  id: string,
  declared: readonly string[],
  { names, unloaded, loadErrors }: BindableWorkflows
): string[] {
  const missing = [...new Set(declared)].filter(
    name => packWorkflowName(names, name) === undefined
  );
  const isListed = (name: string): boolean => packWorkflowName(unloaded, name) !== undefined;
  const refusal = (name: string, reason: string): string => {
    const message = `Binding '${id}' names workflow '${name}', ${reason}`;
    const loadError = findWorkflowLoadError(loadErrors, name);
    return loadError === undefined ? message : `${message}\n${loadError.error}`;
  };
  return [
    ...missing
      .filter(name => !isListed(name))
      .map(name => refusal(name, `which pack '${packKey}' does not provide.`)),
    ...missing
      .filter(isListed)
      .map(name =>
        refusal(
          name,
          `which the ${PLUGIN_MANIFEST_FILE} of pack '${packKey}' lists, but no workflow of that name loaded. Check that its file has that \`name:\`, and that it loads: run \`archon validate workflows --all\`, or with your --workflow-source in place of --all if you gave one.`
        )
      ),
  ];
}

/** What fires a binding, as the self-start refusal names it. Run-failed bindings have no `linked`. */
export type BindingFire =
  { kind: 'run_ended'; outcome: string; linked: boolean } | { kind: 'run_failed' };

/**
 * The refusal of a binding that starts `fired`, the workflow whose end or failure fires it,
 * on the same item, or undefined. A linked start runs on other items, so it is no self-start.
 */
export function selfStartRefusal(
  fired: string,
  started: string,
  fire: BindingFire
): string | undefined {
  if (started !== fired) return undefined;
  if (fire.kind === 'run_failed')
    return `binding starts '${fired}', the workflow whose failure fires it: each run that fails starts another on the same item`;
  if (fire.linked) return undefined;
  return `binding starts '${fired}', the workflow whose end fires it: each run that completes with '${fire.outcome}' starts another on the same item`;
}

/**
 * A problem of one outcome's file of a pack's run-ended binding, as `archon pack bindings`
 * and `archon validate workflows` name it.
 */
export function runEndedBindingProblem(id: string, outcome: string, problem: string): string {
  return `Binding '${id}' (outcome '${outcome}'): ${problem}`;
}
