/**
 * The rules a binding follows wherever it is read, each refused with one message:
 * - a pack's binding may name only a workflow the pack's `archon-plugin.json` lists as an
 *   entrypoint, or any of its stages when it has none (`bindableNames`: `archon pack
 *   bindings`; `archon validate workflows` checks it only for a pack with a manifest);
 * - a binding may not start, on the same item, the workflow whose end or failure fires it
 *   (`selfStartRefusal`: `archon pack bindings` and `archon trigger check` through core's
 *   trigger checks, `archon validate workflows` through `packBindingRefusals`, for every pack).
 */
import { readFile } from 'fs/promises';
import { join } from 'path';
import * as archonPaths from '@archon/paths';
import {
  describeIssues,
  PLUGIN_MANIFEST_FILE,
  workflowPackManifestSchema,
} from '@archon/plugin-manifest';
import { bindingWorkflowNames, declaringPack, packWorkflowName } from './pack-graph';
import { loadPackDeclaration, PackSettingsError } from './pack-settings';
import { kindedPackBinding, type PackBinding, runEndedOutcomes } from './schemas/pack-bindings';
import type { WorkflowWithSource } from './schemas/workflow';
import { packDirectory, type WorkflowSourceRoots } from './workflow-source';
import { readScopePacks } from './workflow-discovery/pack-layout';
import { liveFiles } from './workflow-discovery/files';

/**
 * A pack's bindings and the names they may name, both from the copy that declares the
 * bindings: the entrypoints its directory's `archon-plugin.json` lists, or every stage of the
 * pack when there is no workflow-pack manifest. Discovery reads a pack folder's every
 * workflow while an installed copy holds only its entrypoints, so this is what makes a folder
 * refuse what an installed copy refuses. An entrypoint whose manifest key differs from its
 * YAML `name:` is not found from a folder. Undefined when no copy declares bindings; throws
 * when the manifest cannot be read.
 */
export async function packBindingScope(
  roots: WorkflowSourceRoots,
  workflows: readonly WorkflowWithSource[]
): Promise<
  { bindings: Readonly<Record<string, PackBinding>>; names: readonly string[] } | undefined
> {
  const pack = declaringPack(workflows);
  if (pack?.bindings === undefined) return undefined;
  const all = workflows.map(entry => entry.workflow.name);
  const dir = await packDirectory(roots, pack);
  const manifest = dir === null ? undefined : await readPackManifest(dir);
  const listed = manifest?.entrypoints.flatMap(key => packWorkflowName(all, key) ?? []);
  return { bindings: pack.bindings, names: bindableNames(listed, all) };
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
 * The name and entrypoint keys of the workflow-pack `archon-plugin.json` in `dir`, or
 * undefined when it holds none (or another kind's). Throws when it cannot be read.
 */
async function readPackManifest(
  dir: string
): Promise<{ name: string; entrypoints: string[] } | undefined> {
  const file = join(dir, PLUGIN_MANIFEST_FILE);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, 'utf-8'));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw new Error(`Cannot read ${file}: ${(error as Error).message}`, { cause: error });
  }
  if (typeof raw !== 'object' || raw === null || !('kind' in raw) || raw.kind !== 'workflow-pack')
    return undefined;
  const parsed = workflowPackManifestSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`Invalid ${file}: ${describeIssues(parsed.error)}`);
  return { name: parsed.data.name, entrypoints: Object.keys(parsed.data.entrypoints) };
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
 * The refusals of the bindings `dir`'s `.pack/pack.yaml` declares, under `key` or the
 * manifest name. With a workflow-pack manifest: each workflow it does not list as an
 * entrypoint (whether a listed workflow loaded is not this rule's business). In every pack:
 * each run-ended binding that starts the workflow whose end fires it, with names resolved
 * against the manifest's entrypoints or, without one, `stages`, the names of the workflows
 * discovery loaded from `dir`'s pack. Undefined when `dir` is no pack or has no valid
 * declaration (an invalid one is a load error of every workflow of the pack). A manifest or
 * declaration that cannot be read is one refusal, under `key` or `dir`.
 */
export async function packBindingRefusals(
  dir: string,
  stages: readonly string[],
  key?: string
): Promise<{ key: string; refusals: PackBindingRefusal[] } | undefined> {
  try {
    return await readBindingRefusals(dir, key, stages);
  } catch (error) {
    const message = (error as Error).message;
    return { key: key ?? dir, refusals: [{ message, hint: UNREADABLE_HINT }] };
  }
}

/** `packBindingRefusals`, throwing when the manifest or declaration cannot be read. */
async function readBindingRefusals(
  dir: string,
  key: string | undefined,
  stages: readonly string[]
): Promise<{ key: string; refusals: PackBindingRefusal[] } | undefined> {
  const manifest = await readPackManifest(dir);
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
  const unprovided =
    manifest === undefined
      ? []
      : unprovidedBindingRefusals(packKey, bindings, manifest.entrypoints);
  return {
    key: packKey,
    refusals: [
      ...unprovided.map(message => ({ message, hint: UNPROVIDED_BINDING_HINT })),
      ...selfStartRefusals(bindings, bindableNames(manifest?.entrypoints, stages)).map(message => ({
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

/** The refusal of each workflow `bindings` name that `names`, what the pack lets them bind, lacks. */
function unprovidedBindingRefusals(
  packKey: string,
  bindings: Readonly<Record<string, PackBinding>>,
  names: readonly string[]
): string[] {
  return Object.entries(bindings).flatMap(([id, binding]) =>
    bindingWorkflowNames(binding)
      .filter(declared => packWorkflowName(names, declared) === undefined)
      .map(declared => packBindingWorkflowMissing(packKey, id, declared))
  );
}

/** The refusal of a binding that names a workflow its pack does not let it bind. */
export function packBindingWorkflowMissing(packKey: string, id: string, declared: string): string {
  return `Binding '${id}' names workflow '${declared}', which pack '${packKey}' does not provide.`;
}

/** What fires a binding, as the self-start refusal names it. Run-failed bindings have no `linked`. */
export type BindingFire =
  | { kind: 'run_ended'; outcome: string; linked: boolean }
  | { kind: 'run_failed' };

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
