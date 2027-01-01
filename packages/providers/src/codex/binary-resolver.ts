/**
 * Codex binary resolver.
 *
 * Source installs find the native binary of the pinned `@openai/codex` package in
 * node_modules. That lookup uses `createRequire(import.meta.url)`, which breaks in
 * compiled (bun --compile) binaries where `import.meta.url` is frozen to the build
 * host's path, so compiled builds resolve in this order:
 * 1. `CODEX_BIN_PATH` environment variable
 * 2. `assistants.codex.codexBinaryPath` in config
 * 3. `~/.archon/vendor/codex/<platform-binary>` (user-placed)
 * 4. Autodetect the folder OpenAI's installer uses, then on macOS and Linux npm's default
 *    global install paths, then `codex` on PATH
 * 5. Throw with install instructions, or with a refusal when only npm's `codex.cmd` is there
 *
 * Source installs honor explicit env/config pins, then fall back to
 * {@link resolveBundledCodexBinary}.
 */
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { BUNDLED_IS_BINARY, getArchonHome, createLogger } from '@archon/paths';
import {
  batchFileRefusal,
  classifyBinaryPath,
  findInstalledBinary,
  resolvePinnedBinary,
  type BinaryPathKind,
  type BinaryPinSource,
  type PinnedBinarySpec,
} from '../shared/binary-resolution';
import { ClassifiedProviderError } from '../shared/failure';

export function pathKind(path: string): BinaryPathKind {
  return classifyBinaryPath(path, error => {
    getLog().warn({ err: error, path, code: error.code }, 'codex.path_stat_failed');
  });
}

/** Lazy-initialized logger */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('codex-binary');
  return cachedLog;
}

const CODEX_VENDOR_DIR = 'vendor/codex';

const SUPPORTED_PLATFORMS = ['darwin', 'linux', 'win32'];

const CODEX_BINARY_NAME = process.platform === 'win32' ? 'codex.exe' : 'codex';

/** Which resolution tier produced the Codex binary path. */
export type CodexBinarySource = BinaryPinSource | 'vendor' | 'autodetect' | 'path';

interface CodexBinaryResolution {
  path: string;
  source: CodexBinarySource;
}

/** OpenAI's own install command for this platform, as its README gives it. */
const CODEX_INSTALLER =
  process.platform === 'win32'
    ? 'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"'
    : 'curl -fsSL https://chatgpt.com/codex/install.sh | sh';

const CODEX_PIN: PinnedBinarySpec = {
  binaryName: CODEX_BINARY_NAME,
  binaryLabel: 'Codex',
  executable: 'the Codex CLI binary',
  envVar: 'CODEX_BIN_PATH',
  configKey: 'codexBinaryPath',
  provider: 'codex',
  installPaths: getInstallPaths,
  installer: CODEX_INSTALLER,
  // Late-bound so a spy on this module's pathKind export applies.
  pathKind: path => pathKind(path),
  findUnpinnedCandidate: () => findLowerTierBinary()?.path,
};

/** Returns the vendor binary filename for the current platform, or undefined if unsupported. */
function getVendorBinaryName(): string | undefined {
  if (!SUPPORTED_PLATFORMS.includes(process.platform)) return undefined;
  if (process.arch !== 'x64' && process.arch !== 'arm64') return undefined;
  return CODEX_BINARY_NAME;
}

function findLowerTierBinary(): CodexBinaryResolution | undefined {
  const binaryName = getVendorBinaryName();
  if (binaryName) {
    const vendorBinaryPath = join(getArchonHome(), CODEX_VENDOR_DIR, binaryName);
    if (pathKind(vendorBinaryPath) === 'file') {
      return { path: vendorBinaryPath, source: 'vendor' };
    }
  }

  return findInstalledBinary(CODEX_PIN);
}

/**
 * npm's `codex.cmd` on Windows, looked up only to explain why Codex was not found. It is
 * never a resolution, nor the candidate named for a bad pin.
 */
function findNpmBatchFile(): string | undefined {
  if (process.platform !== 'win32') return undefined;
  const candidates = [join(homedir(), '.npm-global', 'codex.cmd')];
  if (process.env.APPDATA) candidates.unshift(join(process.env.APPDATA, 'npm', 'codex.cmd'));
  const onPath = Bun.which('codex.cmd', { PATH: process.env.PATH });
  if (onPath) candidates.push(onPath);
  return candidates.find(path => CODEX_PIN.pathKind(path) === 'file');
}

/**
 * Resolve the path to the Codex native binary.
 *
 * In dev mode: honors explicit pins, otherwise returns undefined so the turn runs the
 * bundled `@openai/codex` binary.
 * In binary mode: resolves from env/config/vendor dir, or throws with install instructions.
 */
export async function resolveCodexBinaryPath(
  configCodexBinaryPath?: string
): Promise<string | undefined> {
  const resolved = await resolveCodexBinaryWithSource(configCodexBinaryPath);
  return resolved?.path;
}

/**
 * Same resolution as {@link resolveCodexBinaryPath}, but also reports which
 * tier produced the path. Used by `archon doctor` to tell the user how the
 * binary was found (env / config / vendor / autodetect / path). Returns undefined in
 * unpinned dev mode; throws with install instructions in binary mode when unresolved.
 * An invalid explicit env or config pin throws in either mode.
 */
export async function resolveCodexBinaryWithSource(
  configCodexBinaryPath?: string
): Promise<CodexBinaryResolution | undefined> {
  // 1-2. CODEX_BIN_PATH, then config; honored by source installs too.
  // 3-4. Compiled builds only: vendor, then OpenAI's installer, npm's folders and PATH.
  // Source installs fall back to the bundled package instead.
  const resolved =
    resolvePinnedBinary(CODEX_PIN, configCodexBinaryPath) ??
    (BUNDLED_IS_BINARY ? findLowerTierBinary() : undefined);
  if (resolved) {
    getLog().info({ binaryPath: resolved.path, source: resolved.source }, 'codex.binary_resolved');
    return resolved;
  }

  if (!BUNDLED_IS_BINARY) return undefined;

  // 5. Not found: throw with install instructions
  const npmBatchFile = findNpmBatchFile();
  if (npmBatchFile) {
    throw new ClassifiedProviderError('misconfigured', batchFileRefusal(CODEX_PIN, npmBatchFile));
  }

  const isWindows = process.platform === 'win32';
  const vendorPath = `~/.archon/${CODEX_VENDOR_DIR}/`;
  const searched = isWindows
    ? '%LOCALAPPDATA%\\Programs\\OpenAI\\Codex\\bin'
    : "~/.local/bin, npm's global folders";
  const npmNote = isWindows
    ? ''
    : '     After `npm install -g @openai/codex`, `which codex` (such as\n' +
      '     /opt/homebrew/bin/codex) is a Node launcher; the native binary is\n' +
      "     vendor/<target>/bin/codex inside the package's @openai/codex-<platform>\n" +
      '     dependency.\n';
  throw new ClassifiedProviderError(
    'misconfigured',
    `Codex CLI binary not found. Archon looked in ${vendorPath}, ${searched} and on PATH.\n\n` +
      'To fix, choose one of:\n' +
      "  1. Install Codex with OpenAI's installer:\n" +
      `     ${CODEX_INSTALLER}\n\n` +
      `  2. Set CODEX_BIN_PATH to the native codex binary itself.\n${npmNote}\n` +
      `  3. Place the binary at: ${vendorPath}\n\n` +
      '  4. Set the path in config:\n' +
      '     # .archon/config.yaml\n' +
      '     assistants:\n' +
      '       codex:\n' +
      '         codexBinaryPath: /path/to/codex\n'
  );
}

/** The native binary to spawn, and directories its package ships helpers in (ripgrep). */
export interface CodexBinary {
  path: string;
  /** Prepended to the child's PATH, as the package's own launcher does. */
  pathDirs: string[];
}

/** Rust target triple per `platform-arch`; the platform package `@openai/codex-<platform-arch>` vendors it. */
const CODEX_TARGETS: Record<string, string> = {
  'linux-x64': 'x86_64-unknown-linux-musl',
  'linux-arm64': 'aarch64-unknown-linux-musl',
  'darwin-x64': 'x86_64-apple-darwin',
  'darwin-arm64': 'aarch64-apple-darwin',
  'win32-x64': 'x86_64-pc-windows-msvc',
  'win32-arm64': 'aarch64-pc-windows-msvc',
};

/**
 * The native binary of the `@openai/codex` package Archon pins, for source installs with
 * no explicit pin. The package installs one optional platform package holding
 * `vendor/<target>/bin/codex` and a `codex-path` directory of helpers.
 */
export function resolveBundledCodexBinary(): CodexBinary {
  const platformKey = `${process.platform}-${process.arch}`;
  const target = CODEX_TARGETS[platformKey];
  const missing = (detail: string): ClassifiedProviderError =>
    new ClassifiedProviderError(
      'misconfigured',
      `Codex CLI binary not found: ${detail}\n` +
        'Run `bun install` so @openai/codex installs its platform package, or set CODEX_BIN_PATH.'
    );
  if (!target) throw missing(`no Codex build for ${platformKey}`);

  let vendorRoot: string;
  try {
    const codexPackageJson = createRequire(import.meta.url).resolve('@openai/codex/package.json');
    const platformPackageJson = createRequire(codexPackageJson).resolve(
      `@openai/codex-${platformKey}/package.json`
    );
    vendorRoot = join(dirname(platformPackageJson), 'vendor', target);
  } catch (error) {
    throw missing(`@openai/codex-${platformKey} is not installed (${(error as Error).message})`);
  }

  const path = join(vendorRoot, 'bin', CODEX_BINARY_NAME);
  if (pathKind(path) !== 'file') throw missing(`${path} does not exist`);
  const helpers = join(vendorRoot, 'codex-path');
  return { path, pathDirs: pathKind(helpers) === 'directory' ? [helpers] : [] };
}

/**
 * The binary a Codex turn spawns: an explicit pin or a compiled build's lower tiers,
 * else the bundled package. Resolved on every turn, so a changed pin applies to the next one.
 */
export async function resolveCodexBinary(configCodexBinaryPath?: string): Promise<CodexBinary> {
  const pinned = await resolveCodexBinaryPath(configCodexBinaryPath);
  return pinned ? { path: pinned, pathDirs: [] } : resolveBundledCodexBinary();
}

/**
 * The files Codex's known installs create, in search order. OpenAI's own installer comes
 * first, so an old npm install does not win over it:
 *
 *  - `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe` on Windows, and
 *    `~/.local/bin/codex` on macOS and Linux
 *
 * Then, on macOS and Linux, npm's launcher under the prefixes a default install lands at:
 *
 *  - `~/.npm-global/bin/codex`: common when the user ran
 *    `npm config set prefix ~/.npm-global` to avoid root writes
 *  - `/opt/homebrew/bin/codex`: mac Apple Silicon with homebrew-node
 *    (homebrew sets npm prefix to /opt/homebrew)
 *  - `/usr/local/bin/codex`: mac Intel with homebrew-node, or linux
 *    with system-installed node (npm prefix defaults to /usr/local)
 *
 * npm's `codex.cmd` on Windows is not listed: Archon does not start a batch file. Any other
 * install, such as one in a `CODEX_INSTALL_DIR`, is found on PATH or needs a pin.
 */
function getInstallPaths(): string[] {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA;
    return localAppData
      ? [join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin', CODEX_BINARY_NAME)]
      : [];
  }

  return [
    join(homedir(), '.local', 'bin', CODEX_BINARY_NAME),
    join(homedir(), '.npm-global', 'bin', CODEX_BINARY_NAME),
    ...(process.platform === 'darwin' && process.arch === 'arm64'
      ? ['/opt/homebrew/bin/codex']
      : []),
    '/usr/local/bin/codex',
  ];
}
