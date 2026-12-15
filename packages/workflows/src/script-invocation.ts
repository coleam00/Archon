import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { RUN_ARTIFACTS_ENGINE_SUBDIR } from '@archon/paths';
import { EMBEDDED_BUN_SCRIPT_FLAG, readArchonCliCommand } from '@archon/paths/cli-command';
import { BUNDLED_IS_BINARY } from '@archon/paths/bundled-build';
import type { ExecutionContext } from '@archon/provider-contract';
import { scriptApiPreload } from './script-api/preload';
import type { ScriptRuntime } from './script-discovery';

/** A compiled Archon has no CLI command to run a Bun script with, so the step cannot start. */
export class MissingCliCommandError extends Error {
  constructor() {
    super(
      'a compiled Archon runs Bun scripts through the archon CLI, but this process was not started ' +
        'through it (ARCHON_CLI_COMMAND is unset or malformed)'
    );
    this.name = 'MissingCliCommandError';
  }
}

export function scriptInvocation(
  runtime: ScriptRuntime,
  source: ScriptSource,
  deps: readonly string[] = [],
  /** The run's artifact directory; the engine keeps the files the runtime needs in its part of it. */
  artifactsDir: string,
  /**
   * Where the script runs. A compiled Archon runs a host Bun script in its own Bun (see
   * `EMBEDDED_BUN_SCRIPT_FLAG`) instead of the `bun` on PATH; a container run uses the
   * image's `bun`, because the host executable does not exist there.
   */
  execKind: ExecutionContext['kind'] = 'host'
): Invocation {
  if (runtime === 'bun') {
    const preload = scriptApiPreload(artifactsDir);
    return BUNDLED_IS_BINARY && execKind === 'host'
      ? embeddedBunInvocation(preload, source)
      : bunInvocation(preload, source);
  }
  // Keep the checkout's uv project out of the script. --project moves project, config and
  // .python-version discovery from the checkout to an empty engine-owned directory, so the
  // checkout's uv.lock, dependencies, uv.toml, [tool.uv] and Python pin do not apply.
  // --no-project stops uv walking up from that directory into an ancestor's project.
  // --isolated runs in a fresh environment: without it uv still finds the checkout's .venv
  // from the working directory and makes its packages importable, even with --with. The
  // user's own uv config and the script's working directory stay as they are.
  return {
    command: runtime,
    args: [
      'run',
      '--no-project',
      '--isolated',
      '--project',
      uvProjectDir(artifactsDir),
      ...deps.flatMap(dep => ['--with', dep]),
      ...(source.kind === 'inline' ? ['python', '-c', source.code] : [source.path]),
    ],
  };
}

type ScriptSource = { kind: 'inline'; code: string } | { kind: 'file'; path: string };
type Invocation = { command: string; args: string[]; input?: string };

/** The `bun` on PATH. */
function bunInvocation(preload: string, source: ScriptSource): Invocation {
  // Preserve Archon's environment boundary when Bun runs in a repository with .env.
  // Bun reads --preload only where it is placed here: before `-`, and after `run`.
  const preloadFlag = `--preload=${preload}`;
  if (source.kind === 'inline') {
    return { command: 'bun', args: ['--no-env-file', preloadFlag, '-'], input: source.code };
  }
  return { command: 'bun', args: ['--no-env-file', 'run', preloadFlag, source.path] };
}

/** This executable's own Bun, through the hidden argument and nothing in the environment. */
function embeddedBunInvocation(preload: string, source: ScriptSource): Invocation {
  // A compiled server's own executable cannot run the mode, so the launching CLI's command
  // (which the server inherits) is used; a compiled CLI publishes its own.
  const cliCommand = readArchonCliCommand();
  if (!cliCommand) throw new MissingCliCommandError();
  const [command, ...cliArgs] = cliCommand;
  return {
    command,
    args: [
      ...cliArgs,
      EMBEDDED_BUN_SCRIPT_FLAG,
      preload,
      source.kind === 'inline' ? '-' : source.path,
    ],
    ...(source.kind === 'inline' ? { input: source.code } : {}),
  };
}

/** uv refuses a --project directory that does not exist. */
function uvProjectDir(artifactsDir: string): string {
  const dir = join(artifactsDir, RUN_ARTIFACTS_ENGINE_SUBDIR, 'uv-project');
  mkdirSync(dir, { recursive: true });
  return dir;
}
