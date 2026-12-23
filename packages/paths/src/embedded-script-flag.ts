/**
 * The hidden first argument with which a compiled Archon runs one Bun script in itself:
 * `archon --internal-run-bun-script <preload file> <script file | ->`. A compiled Archon
 * carries Bun, so a script step needs no `bun` on PATH. The flag is argv, not environment,
 * so nothing it sets reaches a process the script starts.
 *
 * It has a module of its own, which imports nothing, because the compiled entry reads it before
 * the project's `.env` keys are stripped: `cli-command.ts` would load the logger there.
 */
export const EMBEDDED_BUN_SCRIPT_FLAG = '--internal-run-bun-script';
