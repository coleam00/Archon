import { statSync } from 'node:fs';
import { format, parse, resolve, sep } from 'node:path';
import { BUNDLED_IS_BINARY } from '@archon/paths';
import { ClassifiedProviderError } from './failure';

export type BinaryPathKind = 'file' | 'directory' | 'missing';

/** Append a binary path without collapsing a symlink followed by `..`. */
function appendBinaryPath(directory: string, tail: string): string {
  return format({ root: parse(directory).root, dir: directory, base: tail }).replaceAll('/', sep);
}

/** Child runtimes may spawn in another cwd. Anchor the spelling the host checked,
 * retaining both filesystem traversal and the name of a symlinked launcher. */
export function hostBinaryPath(path: string): string {
  const root = parse(path).root;
  return appendBinaryPath(resolve(root), path.slice(root.length));
}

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
    const contained = appendBinaryPath(rawPath, spec.binaryName);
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
