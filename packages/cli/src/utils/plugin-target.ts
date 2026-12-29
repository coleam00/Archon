import { isAbsolute, resolve } from 'node:path';
import { isPathDirectory } from '../routes/context';

/**
 * The folder a plugin target names, resolved against `projectDir`, or undefined for a plugin on
 * GitHub. One rule for `check` and `add`. A target written as a path (`.`, `./x`, absolute) is a
 * folder also when it is missing, so its error names the folder. Any other is a folder when one
 * is there.
 */
export async function targetFolder(
  target: string,
  projectDir: string
): Promise<string | undefined> {
  const folder = resolve(projectDir, target);
  const written = /^\.{1,2}(?:[\\/]|$)/.test(target) || isAbsolute(target);
  return written || (await isPathDirectory(folder)) ? folder : undefined;
}
