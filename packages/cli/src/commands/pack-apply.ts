/**
 * `archon pack bindings --apply`: make the triggers directory hold exactly the run-ended and
 * asks-settled files one pack produces for one repository.
 *
 * A registered file belongs to the apply only by its `pack` provenance (key and repository),
 * never by its name. A file without provenance was written by hand: no apply removes it, and
 * one at a path the pack writes refuses the apply unless `--force` takes it over. Changes go
 * through the same per-file primitives as `trigger add` (rename into place) and
 * `trigger remove` (one unlink), adds and replaces first: a run that ends meanwhile may see
 * an old file beside a new one, never a moment with neither.
 */
import { readdir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { readListedFile } from '@archon/core/workflows/trigger-files';
import {
  triggerProvenanceSchema,
  type TriggerProvenance,
} from '@archon/workflows/schemas/trigger-provenance';
import { addTriggerFile } from '../triggers/add-trigger-file';
import type { Generated } from './pack-next-steps';
import type { PackBindingsOptions } from './pack-target';

/**
 * A file the apply wants registered: where `pack bindings` writes it, its name there (which
 * `trigger add` keeps in the triggers directory) and its document.
 */
export interface DesiredTriggerFile {
  name: string;
  path: string;
  document: unknown;
}

export function desiredTriggerFile(path: string, document: unknown): DesiredTriggerFile {
  return { name: basename(path), path, document };
}

/** A file in the triggers directory as the apply reads it, without the schema. */
export interface RegisteredTriggerFile {
  name: string;
  file: string;
  /** The parsed JSON, or undefined when the file is not JSON. */
  value: unknown;
  pack: TriggerProvenance | undefined;
}

export interface ApplyScope {
  key: string;
  repository: string;
}

export interface ApplyPlan {
  add: DesiredTriggerFile[];
  replace: DesiredTriggerFile[];
  /** Hand-written files at a path the pack writes, replaced because of `--force`. */
  takeOver: DesiredTriggerFile[];
  unchanged: DesiredTriggerFile[];
  /** This pack's files for the repository that it no longer produces. */
  remove: RegisteredTriggerFile[];
  /** Why the apply cannot run; it writes nothing while any is present. */
  refused: string[];
}

/** Every `*.json` file in `directory`, with its `pack` provenance when it has a valid one. */
export async function readRegisteredTriggerFiles(
  directory: string
): Promise<RegisteredTriggerFile[]> {
  let names: string[];
  try {
    names = (await readdir(directory)).filter(name => name.endsWith('.json')).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const files: RegisteredTriggerFile[] = [];
  for (const name of names) {
    const file = join(directory, name);
    const text = await readListedFile(file);
    if (text === undefined) continue;
    let value: unknown;
    try {
      value = JSON.parse(text) as unknown;
    } catch {
      value = undefined;
    }
    // Read apart from the rest of the file, so an own file that no longer validates is
    // still replaced or removed.
    const raw = (value as { pack?: unknown } | null | undefined)?.pack;
    const parsed = triggerProvenanceSchema.safeParse(raw);
    files.push({ name, file, value, pack: parsed.success ? parsed.data : undefined });
  }
  return files;
}

function ownedBy(pack: TriggerProvenance | undefined, scope: ApplyScope): boolean {
  return pack?.key === scope.key && pack.repository === scope.repository;
}

/**
 * A document as compared for "unchanged": keys sorted, and without `pack.version`, so a pack
 * update that leaves a file's binding as it was does not rewrite it.
 */
function comparable(value: unknown): string {
  const strip = (node: unknown, path: string): unknown => {
    if (Array.isArray(node)) return node.map(entry => strip(entry, ''));
    if (node === null || typeof node !== 'object') return node;
    const entries = Object.entries(node)
      .filter(([key]) => !(path === 'pack' && key === 'version'))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entry]) => [key, strip(entry, path === '' ? key : `${path}.${key}`)]);
    return Object.fromEntries(entries);
  };
  return JSON.stringify(strip(value, ''));
}

/** What an apply of `desired` changes in a directory holding `registered`. */
export function planApply(
  desired: readonly DesiredTriggerFile[],
  registered: readonly RegisteredTriggerFile[],
  scope: ApplyScope,
  force: boolean
): ApplyPlan {
  const plan: ApplyPlan = {
    add: [],
    replace: [],
    takeOver: [],
    unchanged: [],
    remove: [],
    refused: [],
  };
  const byName = new Map(registered.map(file => [file.name, file]));
  const wanted = new Set(desired.map(file => file.name));
  for (const item of desired) {
    const present = byName.get(item.name);
    if (present === undefined) plan.add.push(item);
    else if (ownedBy(present.pack, scope))
      (comparable(present.value) === comparable(item.document)
        ? plan.unchanged
        : plan.replace
      ).push(item);
    else if (present.pack !== undefined)
      plan.refused.push(
        `${present.file} belongs to pack '${present.pack.key}' for ${present.pack.repository}, not to this apply; move it out or apply that pack.`
      );
    else if (force) plan.takeOver.push(item);
    else
      plan.refused.push(
        `${present.file} has no pack provenance, so it counts as written by hand. Pass --force to replace it with the pack's file.`
      );
  }
  for (const file of registered)
    if (ownedBy(file.pack, scope) && !wanted.has(file.name)) plan.remove.push(file);
  return plan;
}

/** Carries out a plan without refusals: adds, replaces and take-overs first, then removes. */
export async function executeApply(plan: ApplyPlan, directory: string): Promise<void> {
  for (const item of [...plan.add, ...plan.replace, ...plan.takeOver])
    await addTriggerFile(item.path, directory);
  // Gone already means nothing is left to remove.
  for (const file of plan.remove) await rm(file.file, { force: true });
}

/** The plan as lines, one per file the apply changes, then one counting each kind. */
export function planLines(plan: ApplyPlan): string[] {
  return [
    ...plan.add.map(item => `  add       ${item.name}`),
    ...plan.replace.map(item => `  replace   ${item.name}`),
    ...plan.takeOver.map(item => `  take over ${item.name} (written by hand; --force)`),
    ...plan.remove.map(file => `  remove    ${file.name}`),
    `${String(plan.add.length)} to add, ${String(plan.replace.length)} to replace, ${String(plan.takeOver.length)} to take over, ${String(plan.remove.length)} to remove, ${String(plan.unchanged.length)} unchanged.`,
  ];
}

/** The flags `--apply` and `--dry-run` refuse together with others. */
export function assertApplyFlags(options: PackBindingsOptions): void {
  if (options.dryRun && !options.apply)
    throw new Error('--dry-run previews an apply; pass it with --apply.');
  // A partial set would read as the rest of the pack's bindings having been dropped.
  if (options.apply && options.only !== undefined)
    throw new Error(
      "--apply registers the pack's whole set for the repository, so it cannot take --only."
    );
}

/**
 * The plan for the run-ended and asks-settled files among `generated`, the ones the triggers
 * directory holds. A plan with refusals throws, naming each, before anything is written.
 */
export async function planPackApply(
  generated: readonly Generated[],
  scope: ApplyScope,
  force: boolean,
  directory: string
): Promise<ApplyPlan> {
  const plan = planApply(
    generated
      .filter(item => item.kind === 'run_ended' || item.kind === 'asks_settled')
      .map(item => desiredTriggerFile(item.path, item.document)),
    await readRegisteredTriggerFiles(directory),
    scope,
    force
  );
  if (plan.refused.length > 0)
    throw new Error(
      [
        `Cannot apply pack '${scope.key}' for ${scope.repository} to ${directory}:`,
        ...plan.refused.map(line => `  ${line}`),
        'Nothing was written.',
      ].join('\n')
    );
  return plan;
}

/** `applied` in `pack bindings --apply --json`: the file names of each change. */
export function appliedJson(plan: ApplyPlan, dryRun: boolean, directory: string) {
  return {
    dryRun,
    directory,
    added: plan.add.map(item => item.name),
    replaced: plan.replace.map(item => item.name),
    takenOver: plan.takeOver.map(item => item.name),
    removed: plan.remove.map(file => file.name),
    unchanged: plan.unchanged.map(item => item.name),
  };
}
