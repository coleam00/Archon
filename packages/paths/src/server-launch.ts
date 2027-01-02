import { parseArgs } from 'node:util';
import { isLogLevel, type LogLevel } from './logger';
import { releaseAsset } from './release-asset';

export interface ServerLaunchOptions {
  cliVersion: string;
  /** Override the port. Range: 1–65535. */
  port?: number;
  /**
   * Override the web dist path (for CLI binary with downloaded web-dist).
   * Only effective in production mode (NODE_ENV=production or WEB_UI_DEV unset).
   */
  webDistPath?: string;
  /** Run no continuation wake pass: this server never continues a due run and writes no watch waker record. */
  noWake?: boolean;
  /**
   * The level the server logs at. An argument and not LOG_LEVEL in its environment, which every
   * process the server starts inherits: there it would read as the operator's own choice.
   */
  logLevel?: LogLevel;
}

export const SERVER_LAUNCH_REQUIRED = 'archon-server is started by `archon serve`';

export function serverReleaseAsset(target: string): string {
  return releaseAsset('archon-server', target);
}

export function serverLaunchArgv(options: ServerLaunchOptions): string[] {
  const argv = ['--cli-version', options.cliVersion];
  if (options.port !== undefined) argv.push('--port', String(options.port));
  if (options.webDistPath !== undefined) argv.push('--web-dist', options.webDistPath);
  if (options.noWake) argv.push('--no-wake');
  if (options.logLevel !== undefined) argv.push('--log-level', options.logLevel);
  return argv;
}

export function parseServerLaunchArgv(args: readonly string[]): ServerLaunchOptions {
  const { values, tokens } = parseArgs({
    args: [...args],
    strict: true,
    tokens: true,
    allowPositionals: false,
    options: {
      'cli-version': { type: 'string' },
      port: { type: 'string' },
      'web-dist': { type: 'string' },
      'no-wake': { type: 'boolean' },
      'log-level': { type: 'string' },
    },
  });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (seen.has(token.name)) throw new Error(`--${token.name} may only be supplied once`);
    seen.add(token.name);
  }
  if (!values['cli-version']) throw new Error(SERVER_LAUNCH_REQUIRED);
  const port = values.port === undefined ? undefined : Number(values.port);
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error('--port must be an integer between 1 and 65535');
  }
  const logLevel = values['log-level'];
  if (logLevel !== undefined && !isLogLevel(logLevel)) {
    throw new Error(`--log-level '${logLevel}' is not a log level`);
  }
  return {
    cliVersion: values['cli-version'],
    port,
    webDistPath: values['web-dist'],
    noWake: values['no-wake'] === true ? true : undefined,
    logLevel,
  };
}
