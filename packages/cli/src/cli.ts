#!/usr/bin/env bun
/**
 * Archon CLI - Run AI workflows from the command line
 *
 * Usage:
 *   archon workflow list [name]       List available workflows
 *   archon workflow run <name> [msg]  Run a workflow
 *   archon version                    Show version info
 */
// Must be the very first import — strips Bun-auto-loaded CWD .env keys before
// any module reads process.env at init time (e.g. @archon/paths/logger reads LOG_LEVEL).
import '@archon/paths/strip-cwd-env-boot';
// Capture explicit chat scope before loading Archon env or command modules.
import './workflow-scope';
// Load Archon env before command imports. loadCliEnv preserves inherited workflow
// identity and prevents repository env from redirecting the user's stored gh login.
import { loadCliEnv } from './load-cli-env';
import { SCHEDULE_LAUNCH_FLAG } from './triggers/schedule-launch-flag';
import {
  captureDetachedInstallContext,
  restoreDetachedInstallContext,
  setLogDestination,
} from '@archon/paths';
// A command's stdout is its output (`archon … > file`, `| jq`, an agent reading
// it); logs are diagnostics. Set before anything below can log.
setLogDestination('stderr');
// A Windows schedule tick's launcher (`triggers/windows-hidden-desktop.ts`). It runs before
// any env loads: the job's wrapper inherits this process's environment, which must stay the
// task's.
if (process.argv[2] === SCHEDULE_LAUNCH_FLAG) {
  const { runScheduleLaunch } = await import('./triggers/windows-hidden-desktop');
  await withDrainedExit(async () => runScheduleLaunch(process.argv[3]));
}
const hasDetachedRunConfigHandoff = process.argv
  .slice(2)
  .includes('--internal-detached-run-config');
const inheritedInstallContext = hasDetachedRunConfigHandoff
  ? captureDetachedInstallContext()
  : undefined;
const inheritedEnv = { ...process.env };
const forgeTrustedEnv = await loadCliEnv(process.cwd());
// The detached parent sealed this payload with its effective install key. Repo
// env still loads normally, but it cannot replace any input that derives the
// install home before the child consumes the accepted snapshot.
if (inheritedInstallContext) {
  restoreDetachedInstallContext(inheritedInstallContext);
}

// Install the pipe-safe `console.log` shim BEFORE any command module imports.
// `console.log` can reach fd 1 as a non-blocking pipe, and short writes are
// silently dropped against a slow reader. The shim delegates through
// `writeStdout` so the stream layer queues short writes and retries `EAGAIN`
// instead of dropping the tail — but delivery is fire-and-forget, so the
// patched `console.log` returns synchronously and the exit path below must
// await `flushPendingWrites()` before `process.exit()`. See
// `utils/exit-with-drain.ts` (the call site that owns the drain) and
// `utils/safe-console.ts` for the underlying shim, and #2400 for the full
// rationale.
import { installPipeSafeConsole } from './utils/safe-console';
import { withDrainedExit } from './utils/exit-with-drain';
import { escapeRunJobIfRequested } from './utils/run-job-escape';
// The dispatcher: argv parsing, the project gate and the command routes.
import { runCli } from './run-cli';
import { hasInstallCredentialEnv } from '@archon/provider-contract';
import { descriptor as claudeDescriptor } from '@archon/providers/claude/descriptor';
installPipeSafeConsole();

// Smart defaults for Claude auth
// If no explicit tokens, default to global auth from `claude /login`
if (!hasInstallCredentialEnv(claudeDescriptor.credentials.specs[0], process.env)) {
  if (process.env.CLAUDE_USE_GLOBAL_AUTH === undefined) {
    process.env.CLAUDE_USE_GLOBAL_AUTH = 'true';
  }
}

import { publishArchonCliCommand } from '@archon/paths/cli-command';

publishArchonCliCommand();

const main = (): Promise<number> =>
  runCli(process.argv.slice(2), { inheritedEnv, forgeTrustedEnv });

// Exit explicitly so a lingering handle (DB pool, spawned child, timer) can
// never leave the CLI hanging after its work is done.
//
// `flushPendingWrites()` is awaited BEFORE `process.exit()` because every
// `console.log` written through the pipe-safe shim is fire-and-forget
// (src/utils/safe-console.ts): the stream callback that resolves the per-
// write promise fires asynchronously, and `process.exit()` does not drain
// `process.stdout`'s pending writes. Without this flush a very-slow reader
// (e.g. `archon … | { sleep 1; cat; }`) would re-introduce the silent-exit-0
// truncation the shim is meant to eliminate — see R1 in the review report.
//
// The `--json` paths do not need this because every JSON emitter already
// awaits `writeStdout` / `writeJsonLine` at the call site
// (src/utils/stdout.ts); the shim only adds the fire-and-forget shape that
// the human-readable call surface requires.
//
// The drain runs on BOTH exits — success and fatal — so a `main()` rejection
// does not get to drop queued stdout bytes just because it is exiting non-
// zero. Splitting the two arms' exit logic would re-open the R9 latency:
// a fatal rejection against a slow reader would truncate and exit 1,
// producing the same silent stdout loss the patch is meant to eliminate.
// The chain wiring — `main().then(exitWithDrain).catch(...)` — lives in
// `withDrainedExit` (`./utils/exit-with-drain.ts`) so cli.ts and the R9
// regression test fixture share a single source of truth. A regression
// that swaps this call for a direct `process.exit` is caught by the
// static-contract test in `safe-console.test.ts`, which reads this file
// as text.
await escapeRunJobIfRequested(process.argv.slice(2), inheritedEnv);
withDrainedExit(main);
