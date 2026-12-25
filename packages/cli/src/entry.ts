#!/usr/bin/env bun
/**
 * The entry point of a compiled Archon. A hidden first argument runs one Bun script in the
 * binary's own Bun (`embedded-script.ts`); anything else is the CLI (`cli.ts`). Source runs
 * use `cli.ts` directly.
 *
 * The check comes first and imports nothing of the CLI, so a script starts with the environment
 * the engine gave it: no `.env` loading, no env stripping, no command routing.
 *
 * The flag is the only static import: `cli.ts` strips the project's `.env` keys as its own first
 * import, so anything loaded here would run before the strip and read those keys.
 * `scripts/check-cli-import-boundary.ts` enforces it.
 */
import { EMBEDDED_BUN_SCRIPT_FLAG } from '@archon/paths/embedded-script-flag';

if (process.argv[2] === EMBEDDED_BUN_SCRIPT_FLAG) {
  const { runEmbeddedScript } = await import('./embedded-script');
  await runEmbeddedScript(process.argv.slice(3));
} else {
  await import('./cli');
}
