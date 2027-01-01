/**
 * What repairs a rule whose file reads but that cannot start, by what is at fault: the rule's own
 * file, something it names that is gone, or another file that repeats it. Removing the rule is
 * offered only where it may be the repair. A file that does not read has its fix from its reader
 * (`trigger-files.ts`).
 */
import { basename, dirname, resolve } from 'node:path';
import { shellWord } from '@archon/paths/shell-word';
import type { BindingSource, TriggerFileReport } from '@archon/workflows/schemas/run-metadata';
import { getTriggersPath, isTriggerFileName, type OnBindingFile, packApply } from './trigger-files';

/**
 * How a fault in a rule's own file is corrected, where `change` says what to change. A pack's
 * file is applied again: an edit by hand would keep it from the pack's later updates. A
 * registration is changed in a copy and added again, and any other file, such as a timer's
 * config, is changed in place. Every fault a check finds in the file itself takes the default,
 * so several of them are one fix.
 */
export function ruleFix(
  { file, pack }: Pick<OnBindingFile, 'file' | 'pack'>,
  change = 'correct what the problem names'
): string {
  const apply = packApply(pack);
  if (apply !== undefined)
    return `${apply}, with the flags you registered it with (a mistake in the pack itself is corrected there first)`;
  return isRegistration(file)
    ? `${change} in a copy of ${file} that keeps its name, then archon trigger add <copy>`
    : `${change} in ${file}`;
}

/**
 * What gives a file's binding a run-as user this install knows, corrected as `ruleFix` says.
 * Without a file, for a start that knows only its binding, it says what to set. That text also
 * reaches chat and MCP, in the stored problem of a refused start, so its command is labelled.
 */
export function runAsUserFix(file?: Pick<OnBindingFile, 'file' | 'pack'>): string {
  const known = 'a user this install knows (on the CLI: `archon trigger whoami` prints yours)';
  if (file === undefined) return `set its runAsUserId to ${known}`;
  const apply = packApply(file.pack);
  if (apply !== undefined)
    return `${apply}, with --run-as <user-id> for a user other than you and the other flags you registered it with`;
  return ruleFix(file, `set runAsUserId to ${known}`);
}

/** What `goneFix` and `duplicateFix` read of a file. */
type RemovableFile = Pick<OnBindingFile, 'file' | 'pack' | 'binding'>;

/**
 * The fix of a rule that names something that is gone: bring it back (`restore`), or name
 * another (`change`). Nobody can tell whether the rule is still wanted, so a registration, which
 * is all `trigger remove` reaches, also gets its removal, as a choice.
 */
function goneFix(file: RemovableFile, restore: string, change: string): string {
  const repair = `${restore}, or ${ruleFix(file, change)}`;
  return isRegistration(file.file)
    ? `${repair}; when nobody wants this rule any more, archon trigger remove ${file.binding.bindingId}`
    : repair;
}

/** The fix of a rule whose workflow, the one it starts or the one that fires it, is not there. */
export function missingWorkflowFix(file: RemovableFile, workflowName: string): string {
  return goneFix(
    file,
    `make workflow '${workflowName}' load where the rule reads it (restore or repair it)`,
    'name another workflow'
  );
}

/** The fix of a rule whose `launch.cwd` does not exist. */
export function missingDirectoryFix(file: RemovableFile, cwd: string): string {
  return goneFix(file, `restore the directory ${cwd}`, 'set binding.launch.cwd to one that exists');
}

/**
 * The fix of a registered rule that another file repeats. Every one of the files gets it, so the
 * removal is worded to leave one of them: removing them all would stop the stage.
 */
export function duplicateFix(file: RemovableFile): string {
  return `keep only one of the files the problem names, and if that is not this one, archon trigger remove ${file.binding.bindingId}; or, to keep both, ${ruleFix(file, 'change what starts this rule')}`;
}

/** A binding whose own file is at fault, as every surface reports it: the file, why and its fix. */
export function bindingReport(file: OnBindingFile, reason: string): TriggerFileReport {
  return { file: file.file, reason, fix: ruleFix(file) };
}

/**
 * A registered trigger file as the source of the starts it makes. Its fix is read only when a
 * start is refused because the workflow it names is not there (`BindingStartsNothingError`).
 */
export function bindingSource(file: OnBindingFile): BindingSource {
  return { file: file.file, fix: missingWorkflowFix(file, file.binding.launch.workflowName) };
}

/** Whether `path` is a file `trigger add` and `trigger remove` reach: one of the triggers directory. */
function isRegistration(path: string): boolean {
  const file = resolve(path);
  return dirname(file) === resolve(getTriggersPath()) && isTriggerFileName(basename(file));
}

/**
 * The file `trigger fire --binding` fired. A registration (`isRegistration`) is fixed as one
 * (`bindingSource`). Any other file, such as a timer's config, even one kept in that directory,
 * is fixed in place and fired again: `trigger remove` would reach a registration of the same
 * binding id instead.
 */
export function firedSource(file: OnBindingFile): BindingSource {
  const path = resolve(file.file);
  if (isRegistration(path)) return bindingSource({ ...file, file: path });
  return {
    file: path,
    fix: `fix ${path}, then fire it again: archon trigger fire --binding ${shellWord(path)}`,
  };
}
