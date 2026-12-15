import { readFile } from 'node:fs/promises';

// Windows CI: `Bun.stdin.text()` on a piped stdin stayed pending without holding the
// event loop open, so the CLI exited 0 having written nothing. The Node stream keeps
// the pipe handle alive until EOF.
export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * The contents `--data-file` names: a path, or `-` for stdin. Authored text reaches a
 * command this way so it never passes through argv or shell quoting.
 */
export async function readDataFile(path: string): Promise<string> {
  return path === '-' ? readStdin() : readFile(path, 'utf8');
}
