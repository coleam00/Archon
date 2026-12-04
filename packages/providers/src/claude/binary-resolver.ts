/**
 * Claude Code CLI resolver for source installs and compiled (bun --compile) archon binaries.
 *
 * The @anthropic-ai/claude-agent-sdk spawns a subprocess using
 * `pathToClaudeCodeExecutable`. In dev mode the SDK resolves this from its
 * own node_modules location; in compiled binaries that path is frozen to
 * the build host's filesystem and does not exist on end-user machines.
 *
 * Resolution order:
 * 1. `CLAUDE_BIN_PATH` environment variable (honored in both modes — escape
 *    hatch for hosts where the SDK's per-platform binary auto-resolution
 *    picks the wrong variant, e.g. glibc Linux + musl SDK package)
 * 2. `assistants.claude.claudeBinaryPath` in config (honored in both modes)
 * 3. Autodetect canonical install path (binary mode only — native installer default)
 * 4. `claude` on PATH (binary mode only — Homebrew, npm global and other installs)
 * 5. Throw with install instructions (binary mode only)
 *
 * In dev mode (BUNDLED_IS_BINARY=false), if neither pin is set, returns
 * undefined so the caller omits `pathToClaudeCodeExecutable` entirely and
 * the SDK resolves via its normal node_modules lookup.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { BUNDLED_IS_BINARY, createLogger } from '@archon/paths';
import {
  appendBinaryCandidateHint,
  appendBinaryPath,
  classifyBinaryPath,
  type BinaryPathKind,
} from '../shared/binary-resolution';
import { ClassifiedProviderError } from '../shared/failure';

/** Platform-specific Claude Code binary filename: `claude.exe` on Windows, `claude` elsewhere. */
export const CLAUDE_BINARY_NAME = process.platform === 'win32' ? 'claude.exe' : 'claude';

export type PathKind = BinaryPathKind;

/**
 * Classify a configured path. The Claude Agent SDK requires a spawnable file:
 * a directory passes `existsSync` but fails downstream as ENOENT inside the
 * SDK's `child_process.spawn`, surfaced as the misleading "native binary not
 * found" error.
 *
 * Non-file, non-directory entries (sockets, FIFOs, etc.) report as 'missing'
 * so the caller's "set to X but unusable" error path fires. Stat errors other
 * than ENOENT/ENOTDIR (e.g. EACCES) are logged before being collapsed to
 * 'missing' so operators have a triage breadcrumb for permission issues that
 * would otherwise surface as a misleading "file does not exist".
 */
export function pathKind(path: string): PathKind {
  return classifyBinaryPath(path, error => {
    getLog().warn({ err: error, path, code: error.code }, 'claude.path_stat_failed');
  });
}

/**
 * Distinguishes missing paths from directories-without-the-expected-binary so
 * the error message tells the user what to fix. Users commonly point at the
 * npm platform-package directory (`@anthropic-ai/claude-code-<platform>`),
 * which contains the binary inside — expand to the contained executable
 * transparently in that case.
 */
function validateAndExpand(
  rawPath: string,
  pin: { sourceLabel: string; removableSetting: string },
  findCandidate?: () => string | undefined
): string {
  const kind = pathKind(rawPath);
  if (kind === 'file') return rawPath;
  let message: string;
  if (kind === 'directory') {
    const candidate = appendBinaryPath(rawPath, CLAUDE_BINARY_NAME);
    if (pathKind(candidate) === 'file') return candidate;
    message =
      `${pin.sourceLabel} is set to "${rawPath}", which is a directory, but it does not contain ${CLAUDE_BINARY_NAME}.\n` +
      'Please point this setting at the Claude Code executable itself (native binary\n' +
      'from the curl/PowerShell installer, or cli.js from an npm global install).';
  } else {
    message =
      `${pin.sourceLabel} is set to "${rawPath}" but the file does not exist.\n` +
      'Please verify the path points to the Claude Code executable (native binary\n' +
      'from the curl/PowerShell installer, or cli.js from an npm global install).';
  }

  throw new ClassifiedProviderError(
    'misconfigured',
    appendBinaryCandidateHint(message, {
      candidatePath: findCandidate?.(),
      binaryLabel: 'Claude Code',
      sourceLabel: pin.sourceLabel,
      removableSetting: pin.removableSetting,
    })
  );
}

/**
 * The native installer path, else `claude` on PATH. Both must be a file: a directory
 * or other non-file would ENOENT inside the SDK's spawn. On Windows the lookup is for
 * `claude.exe` only, so an npm `.cmd` shim, which the SDK cannot spawn, is never picked.
 */
function findUnpinnedBinary(): ClaudeBinaryResolution | undefined {
  const nativeInstallerPath = join(homedir(), '.local', 'bin', CLAUDE_BINARY_NAME);
  if (pathKind(nativeInstallerPath) === 'file') {
    return { path: nativeInstallerPath, source: 'autodetect' };
  }
  const onPath = Bun.which(CLAUDE_BINARY_NAME, { PATH: process.env.PATH });
  if (onPath && pathKind(onPath) === 'file') return { path: onPath, source: 'path' };
  return undefined;
}

/** Lazy-initialized logger */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('claude-binary');
  return cachedLog;
}

const INSTALL_INSTRUCTIONS =
  'Claude Code not found. Archon looked for it at ~/.local/bin/claude and on PATH.\n\n' +
  'To fix, install Claude Code and point Archon at it:\n\n' +
  '  macOS / Linux (recommended — native installer):\n' +
  '    curl -fsSL https://claude.ai/install.sh | bash\n' +
  '    export CLAUDE_BIN_PATH="$HOME/.local/bin/claude"\n\n' +
  '  Windows (PowerShell):\n' +
  '    irm https://claude.ai/install.ps1 | iex\n' +
  '    $env:CLAUDE_BIN_PATH = "$env:USERPROFILE\\.local\\bin\\claude.exe"\n\n' +
  '  Or via npm (alternative):\n' +
  '    npm install -g @anthropic-ai/claude-code\n' +
  '    export CLAUDE_BIN_PATH="$(npm root -g)/@anthropic-ai/claude-code/cli.js"\n\n' +
  'Persist the path in ~/.archon/config.yaml instead of the env var:\n' +
  '    assistants:\n' +
  '      claude:\n' +
  '        claudeBinaryPath: /absolute/path/to/claude\n\n' +
  'See: https://archon.diy/docs/reference/configuration#claude';

/** Which resolution tier produced the Claude binary path. */
export type ClaudeBinarySource = 'env' | 'config' | 'autodetect' | 'path';

/** A resolved Claude binary path plus the tier that produced it. */
export interface ClaudeBinaryResolution {
  path: string;
  source: ClaudeBinarySource;
}

/**
 * Resolve the path to the Claude Code executable (native binary in SDK 0.2.x;
 * legacy `cli.js` is still accepted for operators pinned to npm-installed
 * SDKs that ship a JS entry point).
 *
 * In dev mode: honors env and config pins; otherwise returns undefined
 * (let SDK resolve from its bundled per-platform native binary in
 * `@anthropic-ai/claude-agent-sdk-<platform>`).
 * In binary mode: resolves from env/config/autodetect/PATH, or throws with
 * install instructions.
 */
export async function resolveClaudeBinaryPath(
  configClaudeBinaryPath?: string
): Promise<string | undefined> {
  const resolved = await resolveClaudeBinaryWithSource(configClaudeBinaryPath);
  return resolved?.path;
}

/**
 * Same resolution as {@link resolveClaudeBinaryPath}, but also reports which
 * tier produced the path. Used by `archon doctor` to tell the user how the
 * binary was found (env / config / autodetect / path) instead of asserting that only
 * `CLAUDE_BIN_PATH` counts (#2263). Returns undefined when the SDK should
 * resolve the binary itself; throws with install instructions in binary mode
 * when the whole chain comes up empty.
 */
export async function resolveClaudeBinaryWithSource(
  configClaudeBinaryPath?: string
): Promise<ClaudeBinaryResolution | undefined> {
  // 1. Environment variable override — honored in dev mode too, so operators
  // on libc mismatches (e.g. glibc host with the SDK's musl variant first in
  // its resolution order) can pin a known-good binary without a compiled build.
  const envPath = process.env.CLAUDE_BIN_PATH;
  if (envPath) {
    const resolvedEnv = validateAndExpand(
      envPath,
      { sourceLabel: 'CLAUDE_BIN_PATH', removableSetting: 'CLAUDE_BIN_PATH' },
      BUNDLED_IS_BINARY ? () => findUnpinnedBinary()?.path : undefined
    );
    getLog().info({ binaryPath: resolvedEnv, source: 'env' }, 'claude.binary_resolved');
    return { path: resolvedEnv, source: 'env' };
  }

  // 2. Config file override
  if (configClaudeBinaryPath) {
    const resolvedConfig = validateAndExpand(
      configClaudeBinaryPath,
      {
        sourceLabel: 'assistants.claude.claudeBinaryPath',
        removableSetting: 'claudeBinaryPath',
      },
      BUNDLED_IS_BINARY ? () => findUnpinnedBinary()?.path : undefined
    );
    getLog().info({ binaryPath: resolvedConfig, source: 'config' }, 'claude.binary_resolved');
    return { path: resolvedConfig, source: 'config' };
  }

  if (!BUNDLED_IS_BINARY) return undefined;

  // 3-4. The Anthropic native installer
  // (`curl -fsSL https://claude.ai/install.sh | bash` on macOS/Linux,
  // `irm https://claude.ai/install.ps1 | iex` on Windows) writes the
  // executable to a fixed location relative to $HOME; any other install
  // (Homebrew, npm global) is found on PATH. A path outside both still
  // needs one of the pins above.
  const unpinned = findUnpinnedBinary();
  if (unpinned) {
    getLog().info({ binaryPath: unpinned.path, source: unpinned.source }, 'claude.binary_resolved');
    return unpinned;
  }

  // 5. Not found — throw with install instructions
  throw new ClassifiedProviderError('misconfigured', INSTALL_INSTRUCTIONS);
}
