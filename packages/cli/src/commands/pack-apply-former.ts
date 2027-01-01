/**
 * The pack's files from before the repository was renamed or transferred. A file's name holds
 * the repository, so an apply under the new name writes other files, and the old ones would go
 * on starting work beside them. Here each old file is recognised, once, as it is read, and gets
 * the name of the file that takes its place (`PackFile.former` keeps its own). Everything after
 * that matches by name, so what the operator chose for a rule is found as for any other.
 *
 * An old file is one of the same pack that launches in the same checkout, for a repository that
 * checkout has moved from (`checkoutMovedFrom`). Rules for any other repository are not touched.
 */
import { readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { checkoutMovedFrom } from '@archon/core/services/registration-remote';
import { installRemoteAliases } from '@archon/core/services/remote-aliases';
import { getHomeBindingsPath } from '@archon/paths/archon-paths';
import { sameDirectory } from '@archon/paths/canonical-path';
import { isRecord } from '@archon/paths/record';
import {
  type ApplyPlan,
  type ApplyScope,
  ownName,
  type PackFile,
  provenanceOf,
  readPackFiles,
  type RegisteredFile,
} from './pack-apply-plan';
import type { Generated } from './pack-next-steps';

export interface FormerFiles {
  /** Every pack file under the home's bindings folder but those in `--out`. */
  elsewhere: PackFile[];
  /** The file, under the name of the one that takes its place when it is a former one. */
  renamed: <File extends PackFile>(file: File, nameOf?: (item: Generated) => string) => File;
  /** What the plan says about the former repositories. */
  notes: string[];
}

/** Which of the pack's files a document is: its binding, and the outcome or option it starts on. */
function fileOfPack(document: unknown): string {
  const on = isRecord(document) && isRecord(document.on) ? document.on : {};
  const runEnded = isRecord(on.runEnded) ? on.runEnded.outcome : undefined;
  const asksSettled = isRecord(on.asksSettled) ? on.asksSettled.option : undefined;
  return JSON.stringify([provenanceOf(document)?.binding, runEnded ?? asksSettled]);
}

function launchCwd({ value }: Pick<PackFile, 'value'>): string | undefined {
  const binding = isRecord(value) ? value.binding : undefined;
  const launch = isRecord(binding) ? binding.launch : undefined;
  return isRecord(launch) && typeof launch.cwd === 'string' ? launch.cwd : undefined;
}

/**
 * The pack files in every folder under the home's bindings folder but `outDir`: the default
 * `--out` holds the repository's name, so the old copies are in another folder.
 */
async function copiesElsewhere(outDir: string): Promise<PackFile[]> {
  const home = getHomeBindingsPath();
  const entries = await readdir(home, { recursive: true, withFileTypes: true }).catch(
    (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  );
  const files: PackFile[] = [];
  for (const entry of entries) {
    const folder = join(entry.parentPath, entry.name);
    if (entry.isDirectory() && !(await sameDirectory(folder, outDir)))
      files.push(...(await readPackFiles(folder)));
  }
  return files;
}

/**
 * Finds the former files among `installed`, every pack file the install has in use, and the
 * copies under the home. The checkout's remotes are read only when one could be a former file.
 */
export async function readFormer(
  {
    generated,
    scope,
    cwd,
    outDir,
  }: { generated: readonly Generated[]; scope: ApplyScope; cwd: string; outDir: string },
  installed: readonly Pick<PackFile, 'pack' | 'value'>[]
): Promise<FormerFiles> {
  const elsewhere = await copiesElsewhere(outDir);
  const here = new Set<string>();
  const others = new Set<string>();
  for (const file of [...installed, ...elsewhere]) {
    const { pack } = file;
    if (pack?.key !== scope.key || pack.repository === scope.repository) continue;
    const launch = launchCwd(file);
    if (launch === undefined || !(await sameDirectory(launch, cwd))) continue;
    here.add(launch);
    others.add(pack.repository);
  }
  const moved = new Set<string>();
  const notes: string[] = [];
  const aliases = others.size > 0 ? await installRemoteAliases(`https://${scope.repository}`) : {};
  for (const repository of others) {
    try {
      if (!(await checkoutMovedFrom(cwd, repository, scope.repository, aliases))) continue;
      moved.add(repository);
      notes.push(
        `This checkout was ${repository} before, so the pack's files for that name are replaced.`
      );
    } catch (error) {
      notes.push(
        `The pack's files for ${repository} stay as they are. Whether this checkout was renamed from it cannot be told, because its git remotes cannot be read: ${(error as Error).message.trim()}`
      );
    }
  }
  const successors = new Map(generated.map(item => [fileOfPack(item.document), item]));
  return {
    elsewhere,
    notes,
    renamed: (file, nameOf = ({ path }) => basename(path)) => {
      if (file.pack?.key !== scope.key || !moved.has(file.pack.repository)) return file;
      if (!here.has(launchCwd(file) ?? '')) return file;
      // By the file's own record of its pack, or that of the copy it was registered from.
      const successor = successors.get(
        fileOfPack(isRecord(file.value) ? { ...file.value, pack: file.pack } : undefined)
      );
      return { ...file, former: file.name, name: successor ? nameOf(successor) : file.name };
    },
  };
}

/**
 * Why an edited former file that is active refuses the apply: kept, it would start the same work
 * as the file that takes its place, and removed, the edit would be lost. `remove` is the command
 * that turns it off, and `copies.add` the one that registers the pack's own old copy over it. A
 * timer has no such copy: its job fires the edited file itself.
 */
export function editedFormerRefusals(
  { edited }: ApplyPlan,
  remove: (present: RegisteredFile) => string,
  copies?: {
    files: readonly RegisteredFile[];
    add: (copy: RegisteredFile, present: RegisteredFile) => string;
  }
): string[] {
  return edited.flatMap(({ present, desired }) => {
    if (present.former === undefined || desired === undefined) return [];
    const copy = copies?.files.find(
      file =>
        !file.edited && basename(ownName(file), '.json') === basename(ownName(present), '.json')
    );
    const way =
      copies === undefined || copy === undefined
        ? `turn it off: ${remove(present)}`
        : `register the pack's own copy over it: ${copies.add(copy, present)}`;
    return [
      `${present.file} was edited by hand and is from before the repository was renamed. Beside the file that takes its place it would start the same work twice. Note the edit, then ${way}. Apply again, and make the edit again on ${desired.name}.`,
    ];
  });
}
