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
 *
 * The script is imported, so Bun loads it as it loads any module (ES module or CommonJS, by
 * its own rules). Imports resolve from the project's `node_modules`, package.json `imports` and
 * tsconfig `paths` as under `bun` (the CLI build autoloads package.json and tsconfig.json),
 * but a compiled Bun cannot auto-install a package that is not installed: that works only on
 * source and container runs, which spawn `bun`.
 *
 * The script is made the main module by setting `Bun.main`: Bun then answers `import.meta.main`
 * itself, in every spelling, and no source text is rewritten.
 */
import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { EMBEDDED_BUN_SCRIPT_FLAG } from '@archon/paths/cli-command';

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * A script from stdin is an in-memory module named `[stdin]` in the working directory, as
 * under `bun -`: `import.meta.path`, `.dir` and `.url` match, and its imports resolve from the
 * working directory. Nothing is written to disk, so nothing can be left behind when the
 * process is killed.
 *
 * Bun runs the body of an in-memory module only if it has ES module syntax; plain statements
 * are silently skipped. The appended empty export makes every script one, which runs it. The
 * one thing that differs from `bun -` is that a stdin script with no import or export cannot
 * use `module` or `exports`.
 */
function stdinModule(code: string): string {
  const path = join(process.cwd(), '[stdin]');
  Bun.plugin({
    name: 'archon-stdin-script',
    setup(build) {
      // `bun -` parses stdin with the `tsx` loader.
      build.module(path, () => ({ contents: `${code}\nexport {};\n`, loader: 'tsx' }));
    },
  });
  return path;
}

/** Runs the script and returns when its module has finished; the caller's process then drains. */
export async function runEmbeddedScript(args: readonly string[]): Promise<void> {
  const [preload, source] = args;
  if (!preload || !source) {
    console.error(`usage: archon ${EMBEDDED_BUN_SCRIPT_FLAG} <preload file> <script file | ->`);
    process.exit(2);
  }
  try {
    const fromStdin = source === '-';
    // `bun run` reports a script by its real path.
    const script = fromStdin ? stdinModule(await readStdin()) : realpathSync(resolve(source));
    // Typed read-only, but Bun's setter changes which module `import.meta.main` names.
    Object.assign(Bun, { main: script });
    process.argv = [process.argv[0], fromStdin ? '-' : script];
    await import(pathToFileURL(preload).href);
    await import(fromStdin ? script : pathToFileURL(script).href);
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
}
