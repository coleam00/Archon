/**
 * The one rule for which files `archon pack bindings --apply` adds, replaces, keeps, removes or
 * refuses, whatever set they are in: the triggers directory, `--out` or the owned event files.
 *
 * A file belongs to the apply only by its `pack` provenance (key and repository), never by its
 * name. One without provenance was written by hand: no apply removes it, and one where the pack
 * writes refuses the apply unless `--force` takes it over. The exception is an event file whose
 * binding equals the pack's, such as one written before files carried `pack` or carried over by
 * `event move`: it is rewritten with provenance. A file of the pack's that someone edited is
 * kept and reported, also with `--force`, and holds nothing else back.
 */
import { readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { isTriggerFileName, readListedFile } from '@archon/core/workflows/trigger-files';
import {
  triggerProvenanceSchema,
  type TriggerProvenance,
} from '@archon/workflows/schemas/trigger-provenance';
import { isRecord } from '@archon/paths/record';
import {
  differingFields,
  eventBindingId,
  generatedDigest,
  type GeneratedFileKind,
  generatedPart,
  sortedJson,
} from './pack-generated';

/** A file the apply wants in a set, matched by `name` with the one that is there. */
export interface DesiredFile {
  /** The file name in the triggers directory and `--out`; the binding id of an event file. */
  name: string;
  /** Where the apply writes it. */
  file: string;
  kind: GeneratedFileKind;
  document: Record<string, unknown>;
  /** The pack did not have it at the last apply. */
  isNew?: true;
  /** What to do before `--force` takes over a hand-written file here. */
  beforeForce?: string;
}

/** A file as it is, read without its schema. */
export interface PackFile {
  name: string;
  file: string;
  /** The parsed JSON, or undefined when the file is not JSON. */
  value: unknown;
  /** Its generated part (`generatedPart`). */
  part: unknown;
  pack: TriggerProvenance | undefined;
}

export interface RegisteredFile extends PackFile {
  /** Someone changed its generated part since the pack wrote it. */
  edited: boolean;
}

/** A desired file and the one it takes the place of, when there is one. */
export type PlannedFile = DesiredFile & { present?: RegisteredFile };

export interface ApplyScope {
  key: string;
  repository: string;
}

export interface ApplyPlan {
  add: PlannedFile[];
  replace: PlannedFile[];
  /** Hand-written files where the pack writes, replaced because of `--force`. */
  takeOver: PlannedFile[];
  /** Files whose generated part is already the pack's; only what is recorded beside it changes. */
  rewrite: PlannedFile[];
  unchanged: PlannedFile[];
  /**
   * This pack's files that someone edited, kept as they are: `desired` is what the pack writes
   * there now, or undefined when it dropped the binding.
   */
  edited: { present: RegisteredFile; desired: DesiredFile | undefined }[];
  /** This pack's files for the repository that it no longer produces. */
  remove: RegisteredFile[];
  /** Why the apply cannot run; it writes nothing while any is present. */
  refused: string[];
}

/** The files a plan writes. */
export const writes = ({ add, replace, takeOver, rewrite }: ApplyPlan): PlannedFile[] => [
  ...add,
  ...replace,
  ...takeOver,
  ...rewrite,
];

/** `pack` of a file, read apart from the rest: an own file that no longer validates stays own. */
export function provenanceOf(value: unknown): TriggerProvenance | undefined {
  return triggerProvenanceSchema.safeParse(isRecord(value) ? value.pack : undefined).data;
}

export function ownedBy({ pack }: Pick<PackFile, 'pack'>, scope: ApplyScope): boolean {
  return pack?.key === scope.key && pack.repository === scope.repository;
}

/** One trigger or `--out` file; undefined when nothing is there. */
export async function readPackFile(file: string): Promise<PackFile | undefined> {
  const text = await readListedFile(file);
  if (text === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    value = undefined;
  }
  const kind = eventBindingId(value) === undefined ? 'trigger' : 'event';
  return {
    name: basename(file),
    file,
    value,
    part: generatedPart(value, kind),
    pack: provenanceOf(value),
  };
}

/** Every `*.json` file in `directory`; a missing one holds none. */
export async function readPackFiles(directory: string): Promise<PackFile[]> {
  let names: string[];
  try {
    names = (await readdir(directory)).filter(isTriggerFileName).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const files = await Promise.all(names.map(name => readPackFile(join(directory, name))));
  return files.filter(file => file !== undefined);
}

/**
 * The files with whether each was edited, from the digest the pack recorded. For a file from
 * before that, `copyOf` gives the pack's own `--out` copy: an apply has always written both
 * alike, so one that differs from it, or has none, counts as edited. `--out` itself passes no
 * `copyOf`: with nothing to compare, its files without a digest count as the pack's.
 */
export function withEdits<File extends PackFile>(
  files: readonly File[],
  copyOf?: (file: File) => PackFile | undefined
): (File & RegisteredFile)[] {
  return files.map(file => {
    const digest = file.pack?.digest;
    const edited =
      digest === undefined
        ? copyOf !== undefined && sortedJson(copyOf(file)?.part) !== sortedJson(file.part)
        : digest !== generatedDigest(file.part);
    return { ...file, edited };
  });
}

/** A document as compared for "unchanged": a pack update alone, `pack.version`, is no change. */
function comparable(document: unknown): string | undefined {
  if (!isRecord(document) || !isRecord(document.pack)) return sortedJson(document);
  const { version: _version, ...pack } = document.pack;
  return sortedJson({ ...document, pack });
}

type FileAction =
  | { action: 'add' | 'replace' | 'unchanged' | 'rewrite' | 'takeOver' | 'edited' }
  | { action: 'refuse'; reason: string };

/** What the apply does with one file it wants, given what is there now. */
function fileAction(
  item: DesiredFile,
  present: RegisteredFile | undefined,
  scope: ApplyScope,
  force: boolean
): FileAction {
  if (present === undefined) return { action: 'add' };
  if (present.pack === undefined) return withoutProvenance(item, present, force);
  if (!ownedBy(present, scope))
    return {
      action: 'refuse',
      reason: `${present.file} belongs to pack '${present.pack.key}' for ${present.pack.repository}, not to this apply; move it out or apply that pack.`,
    };
  if (comparable(present.value) === comparable(item.document)) return { action: 'unchanged' };
  if (sortedJson(present.part) === sortedJson(generatedPart(item.document, item.kind)))
    return { action: 'rewrite' };
  return { action: present.edited ? 'edited' : 'replace' };
}

/**
 * What the apply does with a file without provenance where the pack writes. Only the content
 * tells the pack's own event binding from a hand-written one; the name never does.
 */
function withoutProvenance(item: DesiredFile, present: RegisteredFile, force: boolean): FileAction {
  const part = generatedPart(item.document, item.kind);
  const fields =
    item.kind === 'event' && isRecord(part) && isRecord(present.part)
      ? differingFields(present.part, part)
      : undefined;
  if (fields?.length === 0) return { action: 'rewrite' };
  if (force) return { action: 'takeOver' };
  return {
    action: 'refuse',
    reason: [
      fields === undefined
        ? `${present.file} has no pack provenance, so it counts as written by hand. Pass --force to replace it with the pack's file.`
        : `${present.file} has no pack provenance, and differs from the binding the pack writes there in ${fields.join(', ')}. If it is the pack's own file from before files carried 'pack', bring those back to the pack's values and it is rewritten; otherwise pass --force to replace it with the pack's file.`,
      ...(item.beforeForce === undefined ? [] : [item.beforeForce]),
    ].join(' '),
  };
}

/** What an apply of `desired` changes in a set holding `registered`. */
export function planApply(
  desired: readonly DesiredFile[],
  registered: readonly RegisteredFile[],
  scope: ApplyScope,
  force: boolean
): ApplyPlan {
  const plan: ApplyPlan = {
    add: [],
    replace: [],
    takeOver: [],
    rewrite: [],
    unchanged: [],
    edited: [],
    remove: [],
    refused: [],
  };
  const byName = new Map(registered.map(file => [file.name, file]));
  const wanted = new Set(desired.map(file => file.name));
  for (const item of desired) {
    const present = byName.get(item.name);
    const verdict = fileAction(item, present, scope, force);
    if (verdict.action === 'refuse') plan.refused.push(verdict.reason);
    else if (verdict.action !== 'edited')
      plan[verdict.action].push({ ...item, ...(present && { present }) });
    else if (present !== undefined) plan.edited.push({ present, desired: item });
  }
  for (const present of registered) {
    if (!ownedBy(present, scope) || wanted.has(present.name)) continue;
    if (present.edited) plan.edited.push({ present, desired: undefined });
    else plan.remove.push(present);
  }
  return plan;
}
