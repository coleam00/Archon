/**
 * Runs one Bun script in this executable's own Bun. The workflow engine starts a compiled
 * Archon with `--internal-run-bun-script <preload file> <script file | ->` for a `runtime: bun`
 * script step, so a step needs no `bun` on PATH and no environment variable that a process
 * the script starts could inherit.
 *
 * It does what `bun --no-env-file run --preload <preload> <script>` does: the preload
 * registers the `archon:script` module, then the script is imported as the program. Archon's
 * own startup (env loading, command routing) does not run. A compiled binary loads no
 * `.env` of its own. `-` reads the script from stdin, as `bun -` does.
 */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * A script from stdin runs from a temporary file, but resolves its imports as `bun -` does:
 * from the working directory, not from the file's own folder.
 */
function resolveFromCwd(file: string, cwd: string): void {
  Bun.plugin({
    name: 'archon-inline-script-imports',
    setup(build) {
      build.onResolve({ filter: /.*/ }, args => {
        if (args.importer !== file) return undefined;
        try {
          return { path: Bun.resolveSync(args.path, cwd) };
        } catch {
          return undefined;
        }
      });
    },
  });
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The script is imported, not the process's main module, so `import.meta.main` would be false
 * in it. Under `bun run` it is true, and scripts guard their entry point with it. The loader
 * reports the script's real path, which is the one this matches.
 */
function runAsMainModule(file: string): void {
  Bun.plugin({
    name: 'archon-script-main-module',
    setup(build) {
      build.onLoad({ filter: new RegExp(`^${escapeRegExp(file)}$`) }, async args => ({
        contents: (await Bun.file(args.path).text()).replace(/\bimport\.meta\.main\b/g, 'true'),
      }));
    },
  });
}

/** Runs the script and returns when its module has finished; the caller's process then drains. */
export async function runEmbeddedScript(args: readonly string[]): Promise<void> {
  const [preload, source] = args;
  if (!preload || !source) {
    console.error('usage: archon --internal-run-bun-script <preload file> <script file | ->');
    process.exit(2);
  }
  try {
    let script = resolve(source);
    if (source === '-') {
      const tempDir = mkdtempSync(join(tmpdir(), 'archon-script-'));
      // Removed when the process ends, however it ends: a script may call `process.exit` itself.
      process.on('exit', () => rmSync(tempDir, { recursive: true, force: true }));
      script = join(tempDir, 'inline.ts');
      writeFileSync(script, await readStdin(), { mode: 0o600 });
      // The loader reports an importer by its real path, which differs from tmpdir's on macOS.
      resolveFromCwd(realpathSync(script), process.cwd());
    }
    runAsMainModule(realpathSync(script));
    process.argv = [process.argv[0] ?? process.execPath, script];
    await import(pathToFileURL(preload).href);
    await import(pathToFileURL(script).href);
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
}
