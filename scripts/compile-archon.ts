#!/usr/bin/env bun
/**
 * The one recipe for an Archon executable: `bun build --compile` of one entry, with the
 * build-time constants and the embedded packs substituted at compile time. The release
 * build (scripts/build-binaries.sh) and the pack-test runner (scripts/repo-tests.ts) both
 * compile through it, so a test binary is built exactly as a release binary is.
 *
 * An onLoad plugin replaces two modules in the compiled graph only: `@archon/paths`
 * bundled-build.ts gets `BUNDLED_IS_BINARY = true` and the given values, and
 * bundled-data.ts gets the pack contents as literals from generate-bundled-defaults.ts. The
 * checkout is never rewritten, so a failed or interrupted build leaves nothing to restore.
 *
 * Usage: bun scripts/compile-archon.ts --entry <path> --outfile <path> [--target <bun-target>]
 *   --version <v> --commit <sha> --web-dist-sha256 <hex|''> --server-sha256 <hex|''>
 *   --untracked <refuse|embed>
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { bundledDataSource, type UntrackedPackFiles } from './generate-bundled-defaults';

const REPO_ROOT = resolve(import.meta.dir, '..');
const BUNDLED_BUILD = join(REPO_ROOT, 'packages/paths/src/bundled-build.ts');
const BUNDLED_DATA = join(REPO_ROOT, 'packages/workflows/src/defaults/bundled-data.ts');
/** Bun executables are typically 50MB+; anything under 1MB is a broken build. */
const MIN_BINARY_SIZE = 1_000_000;

export interface CompileArchonOptions {
  entry: string;
  outfile: string;
  /** A Bun compile target such as `bun-linux-x64`; the host when omitted. */
  target?: Bun.Build.CompileTarget;
  version: string;
  commit: string;
  /** SHA-256 of archon-web.tar.gz, or '' to let the binary fall back to the remote checksum. */
  webDistSha256: string;
  /** SHA-256 of the server binary a CLI launches, or '' for the server itself. */
  serverSha256: string;
  untracked: UntrackedPackFiles;
}

function bundledBuildSource(options: CompileArchonOptions): string {
  return [
    'export const BUNDLED_IS_BINARY = true;',
    `export const BUNDLED_VERSION = ${JSON.stringify(options.version)};`,
    `export const BUNDLED_GIT_COMMIT = ${JSON.stringify(options.commit)};`,
    `export const BUNDLED_WEB_DIST_SHA256 = ${JSON.stringify(options.webDistSha256)};`,
    `export const BUNDLED_SERVER_SHA256 = ${JSON.stringify(options.serverSha256)};`,
    '',
  ].join('\n');
}

/** Bun.build with the release flags and the two module substitutes. Paths are absolute. */
function compile(
  entry: string,
  outfile: string,
  target: Bun.Build.CompileTarget | undefined,
  substitutes: ReadonlyMap<string, string>
): Promise<Bun.BuildOutput> {
  return Bun.build({
    entrypoints: [entry],
    // Always minify, for release parity. No bytecode: Bun 1.3.11 produced broken bytecode for
    // our module graph (likely @earendil-works/pi-coding-agent's CJS/ESM interop shape),
    // "TypeError: Expected CommonJS module to have a function wrapper" at runtime.
    minify: true,
    compile: {
      ...(target === undefined ? {} : { target }),
      outfile,
      // A standalone executable autoloads .env and bunfig.toml from its working directory
      // unless told not to. Providers run in the target repository, so autoloading would
      // undo strip-cwd-env.ts and hand the repository's keys to them; source mode passes
      // --no-env-file for the same reason.
      autoloadDotenv: false,
      autoloadBunfig: false,
    },
    plugins: [
      {
        name: 'archon-bundled-modules',
        setup(build) {
          // Only the two substituted modules carry these names. Loading one from any other
          // path would compile a binary that runs in source mode while reporting success.
          build.onLoad({ filter: /[\\/]bundled-(build|data)\.ts$/ }, args => {
            const contents = substitutes.get(resolve(args.path));
            if (contents === undefined) {
              throw new Error(
                `${args.path} matches a substituted module name but is not ${[...substitutes.keys()].join(' or ')}`
              );
            }
            return { contents, loader: 'ts' };
          });
        },
      },
    ],
    throw: false,
  });
}

/** Compiles one entry; throws with Bun's logs when the build fails or its output is broken. */
export async function compileArchon(options: CompileArchonOptions): Promise<void> {
  const substitutes = new Map([
    [BUNDLED_BUILD, bundledBuildSource(options)],
    [BUNDLED_DATA, await bundledDataSource(REPO_ROOT, options.untracked)],
  ]);
  const entry = resolve(options.entry);
  const outfile = resolve(options.outfile);
  // Bun.build({ compile }) leaves a copy of the Bun runtime (`.*.bun-build`, about 90MB) in
  // the working directory, on success and on failure (Bun 1.4.5). Build from a scratch
  // directory so neither the checkout nor the output directory collects them. It sits under
  // the checkout's ignored node_modules/.cache, on the same volume as the entry: compiled
  // from the OS temp dir, which Windows CI keeps on C: while the checkout is on D:, the
  // server's `import.meta.main` block never ran and the binary exited 0 doing nothing.
  const cache = join(REPO_ROOT, 'node_modules', '.cache');
  mkdirSync(cache, { recursive: true });
  const cwd = process.cwd();
  const scratch = mkdtempSync(join(cache, 'archon-compile-'));
  process.chdir(scratch);
  let result: Bun.BuildOutput;
  try {
    result = await compile(entry, outfile, options.target, substitutes);
  } finally {
    process.chdir(cwd);
    rmSync(scratch, { recursive: true, force: true });
  }
  if (!result.success) {
    throw new Error(
      `Compiling ${options.entry} failed:\n${result.logs.map(log => String(log)).join('\n')}`
    );
  }
  const size = existsSync(outfile) ? statSync(outfile).size : 0;
  if (size < MIN_BINARY_SIZE) {
    throw new Error(
      `Compiled ${outfile} is missing or suspiciously small (${String(size)} bytes); a Bun executable is at least ${String(MIN_BINARY_SIZE)}`
    );
  }
}

function parseUntracked(value: string | undefined): UntrackedPackFiles {
  if (value === 'refuse' || value === 'embed') return value;
  throw new Error(`--untracked must be refuse or embed, got ${value ?? 'nothing'}`);
}

function required(name: string, value: string | undefined): string {
  if (value === undefined) throw new Error(`--${name} is required`);
  return value;
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      args: Bun.argv.slice(2),
      strict: true,
      options: {
        entry: { type: 'string' },
        outfile: { type: 'string' },
        target: { type: 'string' },
        version: { type: 'string' },
        commit: { type: 'string' },
        'web-dist-sha256': { type: 'string' },
        'server-sha256': { type: 'string' },
        untracked: { type: 'string' },
      },
    });
    await compileArchon({
      entry: required('entry', values.entry),
      outfile: required('outfile', values.outfile),
      // Bun.build rejects a target it does not know.
      target: values.target as Bun.Build.CompileTarget | undefined,
      version: required('version', values.version),
      commit: required('commit', values.commit),
      webDistSha256: required('web-dist-sha256', values['web-dist-sha256']),
      serverSha256: required('server-sha256', values['server-sha256']),
      untracked: parseUntracked(values.untracked),
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
