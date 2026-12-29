#!/usr/bin/env bun
/**
 * The one recipe for an Archon executable: `bun build --compile` of one entry, with the
 * build-time constants, the embedded packs and the docs substituted at compile time. The release
 * build (scripts/build-binaries.sh) and the pack-test runner (scripts/repo-tests.ts) both
 * compile through it, so a test binary is built exactly as a release binary is.
 *
 * Bun.build bundles the entry into a temp directory with an onLoad plugin that replaces three
 * modules only: `@archon/paths` bundled-build.ts gets `BUNDLED_IS_BINARY = true` and the given
 * values, bundled-data.ts gets the pack contents as literals from
 * generate-bundled-defaults.ts, and the CLI's bundled-docs.ts gets the docs pages. The `bun build --compile` CLI then compiles that bundle. The
 * checkout is never rewritten, so a failed or interrupted build leaves nothing to restore.
 *
 * Usage: bun scripts/compile-archon.ts --entry <path> --outfile <path> [--target <bun-target>]
 *   --version <v> --commit <sha> --web-dist-sha256 <hex|''> --server-sha256 <hex|''>
 *   --untracked <refuse|embed>
 */
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { readDocsSite } from '../packages/cli/src/docs/docs-site';
import { bundledDataSource, type UntrackedPackFiles } from './generate-bundled-defaults';

const REPO_ROOT = resolve(import.meta.dir, '..');
const BUNDLED_BUILD = join(REPO_ROOT, 'packages/paths/src/bundled-build.ts');
const BUNDLED_DATA = join(REPO_ROOT, 'packages/workflows/src/defaults/bundled-data.ts');
const BUNDLED_DOCS = join(REPO_ROOT, 'packages/cli/src/docs/bundled-docs.ts');
/** Bun executables are typically 50MB+; anything under 1MB is a broken build. */
const MIN_BINARY_SIZE = 1_000_000;
/**
 * The CLI entry. Only the CLI runs script steps (a compiled `archon serve` runs them through
 * it, on its own Bun), so only its executable reads the project's package.json and
 * tsconfig.json at run time: a step's `node_modules` imports, `imports` map and `paths`
 * aliases then resolve as they do under `bun`.
 */
export const CLI_ENTRY = join(REPO_ROOT, 'packages/cli/src/entry.ts');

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

async function bundledDocsSource(): Promise<string> {
  const groups = await readDocsSite(join(REPO_ROOT, 'packages/docs-web/src/content'));
  return `export const BUNDLED_DOCS = ${JSON.stringify(groups)};\n`;
}

/**
 * Bundles `entry` into `<dir>/entry.js` with the module substitutes. The compile itself is
 * a second step (`compileBundle`): on Windows, an executable that `Bun.build({ compile })`
 * writes names its embedded entry without `.exe`, so `import.meta.main` is false and every
 * entry that gates on it (the server, the plugins) exits 0 doing nothing (Bun 1.4.5, probed on
 * windows-latest). The `bun build --compile` CLI keeps the name, so it does the compile.
 */
async function bundle(
  entry: string,
  dir: string,
  substitutes: ReadonlyMap<string, string>
): Promise<void> {
  const result = await Bun.build({
    entrypoints: [entry],
    target: 'bun',
    outdir: dir,
    naming: 'entry.js',
    // Always minify, for release parity.
    minify: true,
    plugins: [
      {
        name: 'archon-bundled-modules',
        setup(build) {
          // Only the substituted modules carry these names. Loading one from any other
          // path would compile a binary that runs in source mode while reporting success.
          build.onLoad({ filter: /[\\/]bundled-(build|data|docs)\.ts$/ }, args => {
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
  if (!result.success) {
    throw new Error(`Bundling ${entry} failed:\n${result.logs.map(log => String(log)).join('\n')}`);
  }
}

/** Compiles the bundle in `dir` to `outfile` with the release flags. */
async function compileBundle(
  dir: string,
  outfile: string,
  target: Bun.Build.CompileTarget | undefined,
  runsScripts: boolean
): Promise<void> {
  // No --bytecode: Bun 1.3.11 produced broken bytecode for our module graph (likely
  // @earendil-works/pi-coding-agent's CJS/ESM interop shape), "TypeError: Expected CommonJS
  // module to have a function wrapper" at runtime.
  // A standalone executable autoloads .env and bunfig.toml from its working directory unless
  // told not to. Providers run in the target repository, so autoloading would undo
  // strip-cwd-env.ts and hand the repository's keys to them; source mode passes --no-env-file
  // for the same reason.
  // The working directory is `dir`, so any `.*.bun-build` runtime copy the compile leaves
  // behind goes with it.
  const child = Bun.spawn(
    [
      process.execPath,
      'build',
      '--compile',
      '--minify',
      '--no-compile-autoload-dotenv',
      '--no-compile-autoload-bunfig',
      ...(runsScripts ? ['--compile-autoload-package-json', '--compile-autoload-tsconfig'] : []),
      ...(target === undefined ? [] : [`--target=${target}`]),
      `--outfile=${outfile}`,
      'entry.js',
    ],
    { cwd: dir, stdio: ['ignore', 'inherit', 'inherit'] }
  );
  const code = await child.exited;
  if (code !== 0) throw new Error(`Compiling ${outfile} failed: bun build exited ${String(code)}`);
}

/** Compiles one entry; throws when the bundle or the compile fails or its output is broken. */
export async function compileArchon(options: CompileArchonOptions): Promise<void> {
  const substitutes = new Map([
    [BUNDLED_BUILD, bundledBuildSource(options)],
    [BUNDLED_DATA, await bundledDataSource(REPO_ROOT, options.untracked)],
    [BUNDLED_DOCS, await bundledDocsSource()],
  ]);
  const outfile = resolve(options.outfile);
  const dir = mkdtempSync(join(tmpdir(), 'archon-compile-'));
  try {
    const entry = resolve(options.entry);
    await bundle(entry, dir, substitutes);
    await compileBundle(dir, outfile, options.target, entry === CLI_ENTRY);
  } finally {
    rmSync(dir, { recursive: true, force: true });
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
