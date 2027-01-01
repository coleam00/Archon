import { BUNDLED_VERSION } from '@archon/paths/bundled-build';
import { parseServerLaunchArgv, SERVER_LAUNCH_REQUIRED } from '@archon/paths/server-launch';
import type { ServerOptions } from './index';

export async function runServerEntry(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  loadServer: () => Promise<{ startServer: (options: ServerOptions) => Promise<void> }> = () =>
    import('./index')
): Promise<void> {
  const { cliVersion, logLevel, ...launch } = parseServerLaunchArgv(argv);
  const cliCommand = env.ARCHON_CLI_COMMAND;
  if (!cliCommand) throw new Error(SERVER_LAUNCH_REQUIRED);
  if (cliVersion !== BUNDLED_VERSION) {
    throw new Error(
      `archon-server version ${BUNDLED_VERSION} does not match CLI version ${cliVersion}. ` +
        'Run `archon serve --download-only` to fetch the matching server.'
    );
  }
  if (logLevel) {
    const { setLogLevel } = await import('@archon/paths/logger');
    setLogLevel(logLevel);
  }
  const [{ readArchonCliCommand }, { recordLoadedEngine }] = await Promise.all([
    import('@archon/paths/cli-command'),
    import('@archon/paths/engine-fingerprint'),
  ]);
  // The launching CLI's file is the one an update replaces. This executable sits in a folder of
  // its own version, which no update touches, so it would never read as changed.
  const cli = readArchonCliCommand(env)?.[0];
  if (cli !== undefined) recordLoadedEngine(cli);
  const { startServer } = await loadServer();
  // Application env loading must not replace the launcher-owned CLI command.
  env.ARCHON_CLI_COMMAND = cliCommand;
  // The launcher's argument set the server's level. Left here, LOG_LEVEL would reach every command
  // its runs call, whether the shell or one of the env files just loaded set it.
  Reflect.deleteProperty(env, 'LOG_LEVEL');
  await startServer(launch);
}

if (import.meta.main) {
  try {
    await runServerEntry(Bun.argv.slice(2));
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
}
