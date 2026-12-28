import { BUNDLED_IS_BINARY } from '@archon/paths/bundled-build';
import { findableCommand } from '@archon/paths/owned-tree';
import type { ExecutionContext } from '@archon/provider-contract';

export type ScriptRuntime = 'bun' | 'uv';

const EXTENSION_RUNTIME_MAP: Readonly<Partial<Record<string, ScriptRuntime>>> = {
  '.ts': 'bun',
  '.js': 'bun',
  '.py': 'uv',
};

export function getRuntimeForExtension(ext: string): ScriptRuntime | undefined {
  return EXTENSION_RUNTIME_MAP[ext];
}

/** The file extensions a runtime runs, in declaration order (`.ts`, `.js` for bun). */
export function extensionsForRuntime(runtime: ScriptRuntime): string[] {
  return Object.entries(EXTENSION_RUNTIME_MAP)
    .filter(([, mapped]) => mapped === runtime)
    .map(([ext]) => ext);
}

/** How to install each runtime, for a check that finds it missing. */
export const SCRIPT_RUNTIME_INSTALL_HINTS: Readonly<Record<ScriptRuntime, string>> = {
  bun: 'Install bun: https://bun.sh — or run: curl -fsSL https://bun.sh/install | bash',
  uv: 'Install uv: https://docs.astral.sh/uv/getting-started/installation/ — or run: curl -LsSf https://astral.sh/uv/install.sh | sh',
};

/** Where a run on this host looks a runtime up: its working directory and the project's `env:`. */
export interface ScriptRuntimeHost {
  /** The run's working directory; a relative PATH entry resolves against it. */
  cwd: string;
  envVars?: Readonly<Record<string, string>>;
}

/**
 * Whether a bun script runs on this Archon's own Bun instead of the `bun` on PATH. A compiled
 * Archon runs a host script that way (see `EMBEDDED_BUN_SCRIPT_FLAG`); a container run uses the
 * image's `bun`, because the host executable does not exist there, and a source run uses PATH.
 * `scriptInvocation`, the runtime checks and doctor all read this one rule.
 */
export function bunRunsOnOwnBun(execKind: ExecutionContext['kind'] = 'host'): boolean {
  return BUNDLED_IS_BINARY && execKind === 'host';
}

/**
 * Whether a script run on this host would find `runtime`. It is the spawn's own lookup on
 * the env a host run gets (the project's `env:` over the process env, as `runSubprocess`
 * merges it) from the run's working directory, so doctor, `archon validate workflows`,
 * `archon validate commands` and the run cannot disagree.
 *
 * Where `bunRunsOnOwnBun` holds, `bun` counts as found without a lookup.
 */
export function scriptRuntimeOnHostPath(runtime: ScriptRuntime, host: ScriptRuntimeHost): boolean {
  if (runtime === 'bun' && bunRunsOnOwnBun()) return true;
  return findableCommand(runtime, { cwd: host.cwd, env: { ...process.env, ...host.envVars } });
}
