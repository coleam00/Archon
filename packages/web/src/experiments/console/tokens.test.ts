import { expect, test } from 'bun:test';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { compile } from 'tailwindcss';

test('console tokens preserve inherited line height, shared radii and decimal dimensions', async () => {
  const source = readFileSync(new URL('../../index.css', import.meta.url), 'utf8');
  const theme = source.slice(source.indexOf('@theme inline'), source.indexOf('@keyframes'));
  const defaults = readFileSync(new URL(import.meta.resolve('tailwindcss/theme.css')), 'utf8');
  const compiler = await compile(`${defaults}\n${theme}\n@tailwind utilities;`);
  const css = compiler.build([
    'text-console-12',
    'text-console-34',
    'leading-relaxed',
    'rounded-sm',
    'rounded-md',
    'rounded-lg',
    'rounded-xl',
    'rounded-console-12',
    'rounded-console-16',
    'rounded-br',
    'tracking-console-label',
    'py-2.75',
    'w-37.5',
    'w-0.75',
    'gap-4.5',
  ]);
  function declarations(utility: string): string {
    const selector = `.${utility.replaceAll('.', '\\.')} {`;
    const start = css.indexOf(selector);
    expect(start).toBeGreaterThanOrEqual(0);
    return css.slice(start + selector.length, css.indexOf('}', start));
  }
  expect(declarations('text-console-12').trim()).toBe('font-size: 12px;');
  expect(declarations('text-console-34').trim()).toBe('font-size: 34px;');
  expect(declarations('leading-relaxed')).toContain('line-height: var(--leading-relaxed)');
  expect(declarations('rounded-sm')).toContain('calc(var(--radius) - 4px)');
  expect(declarations('rounded-md')).toContain('calc(var(--radius) - 2px)');
  expect(declarations('rounded-lg')).toContain('border-radius: var(--radius)');
  expect(declarations('rounded-xl')).toContain('calc(var(--radius) + 4px)');
  expect(declarations('rounded-console-12')).toContain('border-radius: 12px');
  expect(declarations('rounded-console-16')).toContain('border-radius: 16px');
  expect(declarations('rounded-br')).toContain('border-bottom-right-radius: 0.25rem');
  expect(declarations('tracking-console-label')).toContain('letter-spacing: 0.14em');
  expect(declarations('py-2.75')).toContain('padding-block: calc(var(--spacing) * 2.75)');
  expect(declarations('w-37.5')).toContain('width: calc(var(--spacing) * 37.5)');
  expect(declarations('w-0.75')).toContain('width: calc(var(--spacing) * 0.75)');
  expect(declarations('gap-4.5')).toContain('gap: calc(var(--spacing) * 4.5)');
});

async function compileConsoleStylesheet(): Promise<Awaited<ReturnType<typeof compile>>> {
  const source = readFileSync(new URL('../../index.css', import.meta.url), 'utf8');
  const consoleCss = readFileSync(new URL('./theme.css', import.meta.url), 'utf8');
  return compile(`${source}\n${consoleCss}`, {
    async loadStylesheet(id) {
      if (id.startsWith('https://')) return { path: id, content: '', base: '' };
      const path = fileURLToPath(
        import.meta.resolve(id === 'tailwindcss' ? 'tailwindcss/index.css' : id)
      );
      return { path, content: readFileSync(path, 'utf8'), base: dirname(path) };
    },
  });
}

test('the real console stylesheet resolves body and heading tracking tokens', async () => {
  const css = (await compileConsoleStylesheet()).build([]);
  const variables = new Map(
    [...css.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()])
  );
  for (const [selector, expected] of [
    ['.console-root', '-0.005em'],
    ['.console-root h1, .console-root h2', '-0.028em'],
  ]) {
    const start = css.indexOf(`${selector} {`);
    expect(start).toBeGreaterThanOrEqual(0);
    const block = css.slice(start).split('}')[0];
    const reference = /letter-spacing: var\((--[\w-]+)\)/.exec(block)?.[1];
    expect(reference).toBeDefined();
    expect(reference && variables.get(reference)).toBe(expected);
  }
});

// An unlayered declaration beats every layered one, so an unlayered console rule that sets
// border-color would repaint every Tailwind border utility inside the console (#7171). The default border colour is
// owned by index.css's `@layer base` rule, which resolves the console's own --border.
test('the console stylesheet leaves border colour to layered rules, so border utilities apply', async () => {
  const css = (await compileConsoleStylesheet()).build(['border', 'border-error/40']);
  let unlayered = '';
  let at = 0;
  while (at < css.length) {
    const layer = css.indexOf('@layer', at);
    const open = layer < 0 ? -1 : css.indexOf('{', layer);
    const statementEnd = layer < 0 ? -1 : css.indexOf(';', layer);
    if (layer < 0 || open < 0) {
      unlayered += css.slice(at);
      break;
    }
    unlayered += css.slice(at, layer);
    // `@layer a, b;` declares order and has no block.
    if (statementEnd >= 0 && statementEnd < open) {
      at = statementEnd + 1;
      continue;
    }
    let depth = 1;
    let end = open + 1;
    for (; end < css.length && depth > 0; end++) {
      if (css[end] === '{') depth++;
      else if (css[end] === '}') depth--;
    }
    at = end;
  }
  const consoleRules = [...unlayered.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, selector]) =>
    selector.includes('.console-root')
  );
  expect(consoleRules.length).toBeGreaterThan(0);
  expect(consoleRules.filter(([, , body]) => body.includes('border-color'))).toEqual([]);
  expect(css).toContain('.border-error\\/40 {');
});
