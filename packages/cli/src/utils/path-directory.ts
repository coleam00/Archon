import { stat } from 'node:fs/promises';

/** True when `path` exists and is a directory. */
export async function isPathDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}
