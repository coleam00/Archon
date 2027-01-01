/**
 * Delivers the `archon:script` module to a Bun script's process. The engine starts the
 * script with `--preload=<file>`; the file registers one virtual module whose source is
 * a string inside it. Nothing else the script imports resolves differently, the flag is
 * argv so a process the script starts does not inherit it, and a pack needs no file of
 * its own and no node_modules.
 *
 * The file also repeats an uncaught error's message after everything Bun prints about it: a
 * shortened failure keeps its end, and Bun ends with the paths of the calls. It listens to the
 * monitor event because an `uncaughtException` listener would handle the error, and the failed
 * script would exit 0. A script with such a listener of its own decides what is printed.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { RUN_ARTIFACTS_ENGINE_SUBDIR } from '@archon/paths';
import { replaceFile } from '@archon/paths/replace-file';
import { scriptApiModuleSource } from '@archon/script-api/text';

export { scriptApiDeclaration } from '@archon/script-api/text';

/**
 * The preload file's text, complete in itself: the module's source is a string inside it and
 * imports only Node and Bun built-ins, so a copy written anywhere works under any Bun.
 * `archon script preload` writes this same text for a script run outside the engine.
 */
export const scriptApiPreloadSource = `import { plugin } from 'bun';
import { writeSync } from 'node:fs';
plugin({
  name: 'archon-script',
  setup(build) {
    build.module('archon:script', () => ({ contents: ${JSON.stringify(scriptApiModuleSource)}, loader: 'ts' }));
  },
});
process.on('uncaughtExceptionMonitor', error => {
  if (!(error instanceof Error) || process.listenerCount('uncaughtException') > 0) return;
  process.once('exit', () => {
    writeSync(2, \`\\n\${error.name}: \${error.message}\\n\`);
  });
});
`;
const PRELOAD_FILE = `preload-${createHash('sha256').update(scriptApiPreloadSource).digest('hex').slice(0, 16)}.ts`;

/**
 * The preload file for a Bun script in this run, written on first use.
 *
 * It lives in the engine's part of the run's artifact directory, which a container run
 * mounts at the same path, so the same argv works on both sides of that boundary. The
 * name carries the content's hash and the file arrives by rename, so parallel nodes and
 * a resumed run under another Archon version never read a partial or foreign copy.
 */
export function scriptApiPreload(artifactsDir: string): string {
  const dir = join(artifactsDir, RUN_ARTIFACTS_ENGINE_SUBDIR, 'script-api');
  const path = join(dir, PRELOAD_FILE);
  if (existsSync(path)) return path;
  mkdirSync(dir, { recursive: true });
  replaceFile(path, scriptApiPreloadSource);
  return path;
}
