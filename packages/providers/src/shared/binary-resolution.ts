import { statSync } from 'node:fs';
import { format, parse, resolve, sep } from 'node:path';

export type BinaryPathKind = 'file' | 'directory' | 'missing';

/** Append a binary path without collapsing a symlink followed by `..`. */
export function appendBinaryPath(directory: string, tail: string): string {
  return format({ root: parse(directory).root, dir: directory, base: tail }).replaceAll('/', sep);
}

/** Child runtimes may spawn in another cwd. Anchor the spelling the host checked,
 * retaining both filesystem traversal and the name of a symlinked launcher. */
export function hostBinaryPath(path: string): string {
  const root = parse(path).root;
  return appendBinaryPath(resolve(root), path.slice(root.length));
}

export function classifyBinaryPath(
  path: string,
  onUnexpectedStatError: (error: NodeJS.ErrnoException) => void
): BinaryPathKind {
  try {
    const stat = statSync(path);
    if (stat.isFile()) return 'file';
    if (stat.isDirectory()) return 'directory';
    return 'missing';
  } catch (error) {
    const statError = error as NodeJS.ErrnoException;
    if (statError.code !== 'ENOENT' && statError.code !== 'ENOTDIR') {
      onUnexpectedStatError(statError);
    }
    return 'missing';
  }
}

export function appendBinaryCandidateHint(
  message: string,
  options: {
    candidatePath: string | undefined;
    binaryLabel: string;
    sourceLabel: string;
    removableSetting: string;
  }
): string {
  if (!options.candidatePath) return message;
  return (
    `${message}\n\nA ${options.binaryLabel} binary was found at ${options.candidatePath}.\n` +
    `Update ${options.sourceLabel} to that path, or remove ${options.removableSetting} to let Archon detect it.`
  );
}
