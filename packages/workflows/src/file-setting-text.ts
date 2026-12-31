/** What a start refused for a `file` setting that names no file says, and what clears it. */
import { PACK_SETTING_ORIGIN_TEXT } from './pack-settings';
import type { FileSettingRefusal } from './schemas/pack-settings';

/**
 * A supplied value beats the project file and validate never sees it, so only the binding
 * that supplies it can change it; any other origin the project file overrides.
 */
export function fileSettingFix({
  setting,
  origin,
  settingsFile: file,
}: FileSettingRefusal): string {
  if (origin === 'supplied')
    return `restore the file, or change the value the binding supplies for '${setting}' in its inputs`;
  // The start read the base branch, so a commit on another branch would not reach it.
  return file !== undefined
    ? `on the base branch, add the file, or set '${setting}' to an existing file under 'settings:' in the project's .archon/packs/ file; to try a value first, bring the checkout up to date with the base branch and leave the edit uncommitted; archon validate workflows checks it`
    : `restore the file, or set '${setting}' to an existing file under 'settings:' in the project's .archon/packs/ file; archon validate workflows checks it`;
}

export function fileSettingReason(file: FileSettingRefusal): string {
  const from =
    file.origin === 'project' && file.settingsFile !== undefined
      ? file.settingsFile
      : PACK_SETTING_ORIGIN_TEXT[file.origin];
  return `pack file setting '${file.setting}' names ${file.path}, which does not exist or is not a file (value from ${from})`;
}
