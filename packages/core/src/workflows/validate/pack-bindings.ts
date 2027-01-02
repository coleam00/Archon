/**
 * `archon validate workflows`' static checks of each pack's `.pack/pack.yaml` bindings: the
 * refusals `archon pack bindings` gives, and the inputs a start of a binding would refuse. Also
 * the workflow files directly in a pack's folder, which are not workflows of the pack.
 */
import { stat } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { canonicalPath } from '@archon/paths/canonical-path';
import { PLUGIN_MANIFEST_FILE } from '@archon/plugin-manifest';
import {
  packBindingRefusals,
  rootPackDirs,
  type PackBindingRefusal,
} from '@archon/workflows/pack-binding-rule';
import { nearestPackBindings, packStages, packWorkflowName } from '@archon/workflows/pack-graph';
import { kindedPackBinding, type PackBinding } from '@archon/workflows/schemas/pack-bindings';
import { PACK_DECLARATION_PATH } from '@archon/workflows/pack-settings';
import type {
  ResolvedWorkflow,
  WorkflowLoadError,
  WorkflowWithSource,
} from '@archon/workflows/schemas/workflow';
import { liveFiles } from '@archon/workflows/workflow-files';
import { loosePackFiles, readScopePacks, type LoosePackFile } from '@archon/workflows/pack-layout';
import {
  DEFAULT_WORKFLOW_SOURCE_CONFIG,
  liveSourceRoots,
  loadablePackFolder,
} from '@archon/workflows/workflow-source';
import { makeWorkflowResult } from '@archon/workflows/validator';
import type { ValidationIssue, WorkflowValidationResult } from '@archon/workflows/validator';
import { startedWorkflowInputProblems } from '../binding-workflow';
import { packWakeInputProblems } from '../declared-inputs';

/**
 * Each pack whose `.pack/pack.yaml` breaks a rule of `packBindingRefusals` (a binding to a
 * workflow not listed as an entrypoint, in a pack with a manifest, or a run-ended self-start,
 * in any pack), with the refusal `archon pack bindings` gives. The packs checked are those of
 * `root`, the project or explicit source, and `manifestDir` (`nearestManifestDir`), which may
 * be a plugin kept in a repository subdirectory, which discovery does not read. A pack under
 * `root`'s workflow folder has as its stages the workflows `workflowEntries` holds under its
 * folder name (`packStages`, as `archon pack bindings` reads them); `root` and `manifestDir`
 * have none, since without a manifest they are not packs to discovery. A manifest that does
 * not read is reported here only when none of `loadErrors`, the load errors this call reports,
 * is of that file.
 */
export async function packBindingResults(
  root: string,
  manifestDir: string | undefined,
  workflowEntries: readonly WorkflowWithSource[],
  loadErrors: readonly WorkflowLoadError[]
): Promise<WorkflowValidationResult[]> {
  const dirs = new Map<string, string | undefined>();
  for (const { dir, key } of await rootPackDirs(root)) dirs.set(await canonicalPath(dir), key);
  if (manifestDir !== undefined && !dirs.has(manifestDir)) dirs.set(manifestDir, undefined);
  // Discovery names a file of `root`'s own pack by its path in the pack, or in full.
  const reported = new Set(
    await Promise.all(
      loadErrors
        .filter(({ filename }) => basename(filename) === PLUGIN_MANIFEST_FILE)
        .map(({ filename }) => canonicalPath(dirname(resolve(root, filename))))
    )
  );
  const results: WorkflowValidationResult[] = [];
  for (const [dir, key] of dirs) {
    const stages =
      key === undefined ? [] : packStages(workflowEntries, key).map(entry => entry.workflow.name);
    const found = await packBindingRefusals(dir, stages, key);
    if (found === undefined) continue;
    if ('refusals' in found) results.push(...refusalResult(found.key, found.refusals));
    else if (!reported.has(dir)) results.push(...refusalResult(found.key, [found.unreadable]));
  }
  return results;
}

/** One pack's refusals as a result under its declaration, or nothing when there are none. */
function refusalResult(
  key: string,
  all: readonly PackBindingRefusal[]
): WorkflowValidationResult[] {
  const issues = all.map(
    (r): ValidationIssue => ({ level: 'error', field: 'pack_bindings', ...r })
  );
  return issues.length > 0 ? [makeWorkflowResult(`${key}: ${PACK_DECLARATION_PATH}`, issues)] : [];
}

/** A pack with workflow files directly in its folder. */
export interface LoosePack {
  readonly key: string;
  readonly files: readonly LoosePackFile[];
}

/**
 * Each pack of `root`, the project or explicit source, and with `includeHome` of the Archon
 * home, that has workflow files directly in its folder (`loosePackFiles`).
 */
export async function loosePacks(root: string, includeHome: boolean): Promise<LoosePack[]> {
  const dirs = new Map<string, { dir: string; key: string }>();
  for (const { dir, key = (await loadablePackFolder(dir))?.name } of await rootPackDirs(root))
    if (key !== undefined) dirs.set(await canonicalPath(dir), { dir, key });
  if (includeHome) {
    const home = await readScopePacks(
      liveFiles,
      liveSourceRoots(root, DEFAULT_WORKFLOW_SOURCE_CONFIG).globalWorkflows
    );
    // A project at the home's parent folder reads the same packs in both scopes.
    for (const { path: dir, name: key } of home.packs)
      dirs.set(await canonicalPath(dir), { dir, key });
  }
  const packs: LoosePack[] = [];
  for (const { dir, key } of dirs.values()) {
    const files = await loosePackFiles(liveFiles, dir, key);
    if (files.length > 0) packs.push({ key, files });
  }
  return packs;
}

/**
 * One result per pack of `loosePacks`. A warning, not an error: without a manifest the file
 * still loads and runs, and with one it is known only by its shape, which must not fail a pack
 * whose own workflows are fine.
 */
export function loosePackFileResults(packs: readonly LoosePack[]): WorkflowValidationResult[] {
  return packs.map(({ key, files }) =>
    makeWorkflowResult(
      `${key}/`,
      files.map(
        ({ message, hint }): ValidationIssue => ({
          level: 'warning',
          field: 'pack_layout',
          message,
          hint,
        })
      )
    )
  );
}

/**
 * The nearest directory at or above `from`, up to `root`, holding an `archon-plugin.json`;
 * only `from` itself when it lies outside `root`. Canonical, as the root from git is. Every
 * check of one call reads the manifest from here, so they answer alike from any folder of a pack.
 */
export async function nearestManifestDir(from: string, root: string): Promise<string | undefined> {
  const top = await canonicalPath(root);
  let dir = await canonicalPath(from);
  const inside = !relative(top, dir).startsWith('..');
  for (;;) {
    const present = await stat(join(dir, PLUGIN_MANIFEST_FILE)).then(
      () => true,
      () => false
    );
    if (present) return dir;
    if (!inside || dir === top || dirname(dir) === dir) return undefined;
    dir = dirname(dir);
  }
}

/**
 * What is wrong with the inputs of each binding a pack declares, as errors by workflow name
 * (`bindingInputProblems`). `packs` holds each pack's workflows. A workflow the pack's manifest
 * does not list is `packBindingResults`'.
 */
export function bindingInputIssues(
  packs: Iterable<readonly WorkflowWithSource[]>
): Map<string, ValidationIssue[]> {
  const issues = new Map<string, ValidationIssue[]>();
  for (const workflows of packs) {
    const stages = workflows.map(entry => entry.workflow);
    for (const [id, binding] of Object.entries(nearestPackBindings(workflows) ?? {}))
      for (const { workflow, problem, hint } of bindingInputProblems(binding, stages))
        issues.set(workflow, [
          ...(issues.get(workflow) ?? []),
          {
            level: 'error',
            field: 'pack_bindings',
            message: `binding '${id}' in ${PACK_DECLARATION_PATH}: ${problem}`,
            hint,
          },
        ]);
  }
  return issues;
}

/**
 * - An input a wake binding reads, as `{ input }`, that its `wake.workflow` does not declare:
 *   the run that left the wait has no such input, so the read maps nothing on every start.
 *   `archon pack bindings` refuses it too.
 * - Inputs the started workflow would refuse on every start, such as a required one, or the
 *   message it needs, that the binding does not give (`packStartInputProblems`).
 */
function bindingInputProblems(
  binding: PackBinding,
  stages: readonly ResolvedWorkflow[]
): { workflow: string; problem: string; hint: string }[] {
  const wake = packWakeInputProblems(binding, stages);
  const name = packWorkflowName(
    stages.map(stage => stage.name),
    binding.workflow
  );
  const started = stages.filter(stage => stage.name === name);
  const reads = wake === undefined ? [] : wake.problems.map(problem => ({ ...wake, problem }));
  return [
    ...reads.map(({ waiting, problem }) => ({
      workflow: waiting,
      problem,
      hint: 'Declare the input in the waiting workflow, or map it from somewhere else; a wake start reads the inputs of the run that left the wait.',
    })),
    ...started.flatMap(stage =>
      packStartInputProblems(binding, stage).map(problem => ({
        workflow: stage.name,
        problem,
        hint: "Every start of this binding is refused. Fix the binding's `inputs:`, or the workflow's.",
      }))
    ),
  ];
}

/**
 * Why every start of a pack's binding would be refused for its inputs, by the check a written
 * binding gets (`startedWorkflowInputProblems`). An input only a start knows is checked by
 * name. A workflow without `inputs:` takes any text the operator's repository fills in
 * (`repo`, `binding`), so those are not checked there.
 */
function packStartInputProblems(binding: PackBinding, workflow: ResolvedWorkflow): string[] {
  const literals: Record<string, string> = {};
  const mapped: string[] = [];
  for (const [name, input] of Object.entries(binding.inputs)) {
    if (typeof input === 'string') literals[name] = input;
    else if (workflow.inputs !== undefined || !('repo' in input || 'binding' in input))
      mapped.push(name);
  }
  const kinded = kindedPackBinding(binding);
  if (kinded.kind === 'clock' && kinded.binding.clock.input !== undefined)
    mapped.push(kinded.binding.clock.input);
  return startedWorkflowInputProblems(
    { workflow },
    literals,
    kinded.kind === 'fire' ? 'at-fire' : { mapped }
  );
}
