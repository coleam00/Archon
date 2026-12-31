import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

// Windows CI: `Bun.stdin.text()` on a piped stdin stayed pending without holding the
// event loop open, so the CLI exited 0 having written nothing. The Node stream keeps
// the pipe handle alive until EOF.
export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString('utf8');
}

/** A command given wrongly. Its message says how, and never quotes a file's content. */
export class UsageError extends Error {}

/** The text of the file at `path`, relative to `cwd`, or a usage error naming `what` reads it. */
export async function fileText(path: string, cwd: string, what: string): Promise<string> {
  const file = resolve(cwd, path);
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    throw new UsageError(`${what} cannot read '${file}': ${err.code ?? err.message}`);
  }
}

/**
 * The contents `--data-file` names: a path, relative to `cwd`, or `-` for stdin. Authored text
 * reaches a command this way so it never passes through argv or shell quoting.
 */
export async function readDataFile(path: string, cwd: string): Promise<string> {
  return path === '-' ? readStdin() : fileText(path, cwd, '--data-file');
}
