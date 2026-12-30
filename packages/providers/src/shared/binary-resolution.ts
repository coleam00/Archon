import { statSync } from 'node:fs';
import { homedir } from 'node:os';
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
  pathKind: (path: string) => BinaryPathKind;
  /** The binary an unpinned compiled build would use, named in the error for a bad pin. */
  findUnpinnedCandidate: () => string | undefined;
}

/**
 * The last unpinned tiers a compiled build shares across providers: the native installer's
 * `~/.local/bin/<binaryName>` (source `autodetect`), else `<binaryName>` on PATH (source
 * `path`). A hit must classify as a file, since a directory fails later inside the spawn.
 * The lookup is for the native binary name only, so on Windows an npm `.cmd` shim on PATH
 * is never picked.
 */
export function findInstalledBinary(
  spec: Pick<PinnedBinarySpec, 'binaryName' | 'pathKind'>
): { path: string; source: 'autodetect' | 'path' } | undefined {
  const installerPath = join(homedir(), '.local', 'bin', spec.binaryName);
  if (spec.pathKind(installerPath) === 'file') return { path: installerPath, source: 'autodetect' };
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
  if (kind === 'file') return rawPath;
  const note = spec.executableNote ?? '';
  let message: string;
  if (kind === 'directory') {
    const contained = join(rawPath, spec.binaryName);
    if (spec.pathKind(contained) === 'file') return contained;
    message =
      `${sourceLabel} is set to "${rawPath}", which is a directory, but it does not contain ${spec.binaryName}.\n` +
      `Please point this setting at ${spec.executable} itself${note}.`;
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
