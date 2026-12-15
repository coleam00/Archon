import { BUNDLED_IS_BINARY } from '@archon/paths/bundled-build';
import { findableCommand } from '@archon/paths/owned-tree';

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
 * Whether a script run on this host would find `runtime`. It is the spawn's own lookup on
 * the env a host run gets (the project's `env:` over the process env, as `runSubprocess`
 * merges it) from the run's working directory, so doctor, `archon validate workflows`,
 * `archon validate commands` and the run cannot disagree.
 *
 * A compiled Archon runs bun scripts on its own Bun (`scriptInvocation`), so `bun` counts as
 * found there without a lookup.
 */
export function scriptRuntimeOnHostPath(runtime: ScriptRuntime, host: ScriptRuntimeHost): boolean {
  if (runtime === 'bun' && BUNDLED_IS_BINARY) return true;
  return findableCommand(runtime, { cwd: host.cwd, env: { ...process.env, ...host.envVars } });
}
