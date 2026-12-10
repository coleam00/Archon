/**
 * Where the build takes each companion file a maintained plugin manifest declares
 * (`companions` in `plugins/<plugin>/archon-plugin.json`). build-binaries.sh copies the
 * file from here beside the compiled plugin under its release asset name.
 *
 *   bun scripts/plugin-companion-sources.ts <file>   prints the source path of <file>
 */
import { dirname, join } from 'node:path';

const providers = join(import.meta.dir, '../packages/providers');

/**
 * Each source resolves through the dependency that loads the file at run time, the same
 * resolution Bun's bundler follows when it embeds that dependency's code in the plugin.
 * The file therefore matches the embedded code by construction, with no pinned version.
 */
const sources: Record<string, () => string> = {
  // Pi's read tool resizes images with photon-node, whose code reads this wasm from its own
  // folder. A compiled plugin has no such folder, so Pi falls back to the executable's.
  'photon_rs_bg.wasm': () =>
    Bun.resolveSync(
      '@silvia-odwyer/photon-node/photon_rs_bg.wasm',
      dirname(Bun.resolveSync('@earendil-works/pi-coding-agent', providers))
    ),
};

export const COMPANION_SOURCE_FILES: readonly string[] = Object.keys(sources);

export function companionSource(file: string): string {
  const source = sources[file];
  if (!source) throw new Error(`No build source for companion file ${file}`);
  return source();
}

if (import.meta.main) {
  const [file] = process.argv.slice(2);
  if (!file) throw new Error('Usage: plugin-companion-sources.ts <file>');
  console.log(companionSource(file));
}
