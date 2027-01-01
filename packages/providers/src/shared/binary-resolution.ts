import { statSync } from 'node:fs';
import { join } from 'node:path';
import { BUNDLED_IS_BINARY } from '@archon/paths';
import { ClassifiedProviderError } from './failure';

export type BinaryPathKind = 'file' | 'directory' | 'missing';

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

function appendBinaryCandidateHint(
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

/** Where an explicit binary pin came from: the provider's env var or its config key. */
export type BinaryPinSource = 'env' | 'config';

/** What a provider supplies to resolve and diagnose an explicit binary pin. */
export interface PinnedBinarySpec {
  /** Executable filename a pinned directory is expanded to, e.g. `claude.exe` on Windows. */
  binaryName: string;
  /** Product name in the "binary was found at" hint, e.g. `Claude Code`. */
  binaryLabel: string;
  /** Noun phrase for the executable in error text, e.g. `the Codex CLI binary`. */
  executable: string;
  /** Extra detail appended after `executable` in error text, with its leading space. */
  executableNote?: string;
  envVar: string;
  /** Config key under `assistants.<provider>`, e.g. `codexBinaryPath`. */
  configKey: string;
  provider: string;
  /**
   * The files this provider's known installs create, in search order, the vendor's own
   * installer first. A function because it reads the home folder and env at call time.
   */
  installPaths: () => string[];
  /** The vendor's own install command on this platform. */
  installer: string;
  pathKind: (path: string) => BinaryPathKind;
  /** The binary an unpinned compiled build would use, named in the error for a bad pin. */
  findUnpinnedCandidate: () => string | undefined;
}

/**
 * Whether a path names a Windows batch file, such as the `.cmd` shim npm creates. Archon
 * starts none as a provider's program: Bun refuses to spawn them.
 */
export function isBatchFile(path: string): boolean {
  return /\.(cmd|bat)$/i.test(path);
}

/** Why Archon refuses the batch file at `path`, and what to install instead. */
export function batchFileRefusal(
  spec: Pick<PinnedBinarySpec, 'binaryLabel' | 'installer'>,
  path: string
): string {
  return (
    `Archon cannot start ${path}: it is a Windows batch file, such as the one npm installs.\n` +
    `Install ${spec.binaryLabel} with its own installer instead (on Windows, in PowerShell):\n` +
    `  ${spec.installer}`
  );
}

/**
 * The last unpinned tiers a compiled build shares across providers: the provider's
 * `installPaths` in order (source `autodetect`), else `<binaryName>` on PATH (source
 * `path`). A hit must classify as a file, since a directory fails later inside the spawn.
 * PATH is searched for the native binary name only, so on Windows an npm `.cmd` shim there
 * is never picked.
 */
export function findInstalledBinary(
  spec: Pick<PinnedBinarySpec, 'binaryName' | 'installPaths' | 'pathKind'>
): { path: string; source: 'autodetect' | 'path' } | undefined {
  const installed = spec.installPaths().find(path => spec.pathKind(path) === 'file');
  if (installed) return { path: installed, source: 'autodetect' };
  const onPath = Bun.which(spec.binaryName, { PATH: process.env.PATH });
  if (onPath && spec.pathKind(onPath) === 'file') return { path: onPath, source: 'path' };
  return undefined;
}

/**
 * Resolve an explicit env or config pin. The env var wins over config. Returns
 * undefined when neither is set; throws a misconfigured error when the pin is
 * unusable. A directory pin expands to the executable it contains, because
 * operators often point at an npm platform-package directory.
 */
export function resolvePinnedBinary(
  spec: PinnedBinarySpec,
  configPath: string | undefined
): { path: string; source: BinaryPinSource } | undefined {
  const envPath = process.env[spec.envVar];
  if (envPath) {
    return {
      path: validateAndExpand(spec, envPath, spec.envVar, spec.envVar),
      source: 'env',
    };
  }
  if (configPath) {
    return {
      path: validateAndExpand(
        spec,
        configPath,
        `assistants.${spec.provider}.${spec.configKey}`,
        spec.configKey
      ),
      source: 'config',
    };
  }
  return undefined;
}

function validateAndExpand(
  spec: PinnedBinarySpec,
  rawPath: string,
  sourceLabel: string,
  removableSetting: string
): string {
  const kind = spec.pathKind(rawPath);
  const batchFile = kind !== 'directory' && isBatchFile(rawPath);
  if (kind === 'file' && !batchFile) return rawPath;
  const note = spec.executableNote ?? '';
  let message: string;
  if (kind === 'directory') {
    const contained = join(rawPath, spec.binaryName);
    if (spec.pathKind(contained) === 'file') return contained;
    message =
      `${sourceLabel} is set to "${rawPath}", which is a directory, but it does not contain ${spec.binaryName}.\n` +
      `Please point this setting at ${spec.executable} itself${note}.`;
  } else if (batchFile) {
    message = `${sourceLabel} is set to a file Archon does not start.\n${batchFileRefusal(spec, rawPath)}`;
  } else {
    message =
      `${sourceLabel} is set to "${rawPath}" but the file does not exist.\n` +
      `Please verify the path points to ${spec.executable}${note}.`;
  }

  // Only compiled builds fall back to an unpinned binary once the pin is removed.
  throw new ClassifiedProviderError(
    'misconfigured',
    appendBinaryCandidateHint(message, {
      candidatePath: BUNDLED_IS_BINARY ? spec.findUnpinnedCandidate() : undefined,
      binaryLabel: spec.binaryLabel,
      sourceLabel,
      removableSetting,
    })
  );
}
