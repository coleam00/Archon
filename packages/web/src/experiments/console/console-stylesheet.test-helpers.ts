import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from 'tailwindcss';

/**
 * The stylesheet the console ships: index.css, then the console theme and the factory's
 * styles, as ConsoleApp loads them.
 * `build(candidates)` emits it with the utilities those class names need.
 */
export async function compileConsoleStylesheet(): Promise<Awaited<ReturnType<typeof compile>>> {
  const source = readFileSync(new URL('../../index.css', import.meta.url), 'utf8');
  const consoleCss = readFileSync(new URL('./theme.css', import.meta.url), 'utf8');
  const factoryCss = readFileSync(new URL('./factory/factory.css', import.meta.url), 'utf8');
  return compile(`${source}\n${consoleCss}\n${factoryCss}`, {
    async loadStylesheet(id) {
      // The web font import: a browser fetches it, a compile does not need it.
      if (id.startsWith('https://')) return { path: id, content: '', base: '' };
      const path = fileURLToPath(
        import.meta.resolve(id === 'tailwindcss' ? 'tailwindcss/index.css' : id)
      );
      return { path, content: readFileSync(path, 'utf8'), base: dirname(path) };
    },
  });
}
