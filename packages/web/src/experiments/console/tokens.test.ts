import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { CSSStyleRule, Window } from 'happy-dom';
import { compile } from 'tailwindcss';
import { compileConsoleStylesheet } from './console-stylesheet.test-helpers';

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

test('border colour utilities win in the console, and a bare border keeps its scope border token', async () => {
  const css = (await compileConsoleStylesheet()).build([
    'border-error/40',
    'border-warning/50',
    'border-border-bright',
    'border-destructive/40',
  ]);
  const layers = [...css.matchAll(/@layer ([^{;]+)/g)].flatMap(([, names]) =>
    names.split(',').map(name => name.trim())
  );
  expect([...new Set(layers)].at(-1)).toBe('utilities');
  const [, bare] = /@layer base \{\s*\* \{\s*([^;]*);/.exec(css) ?? [];
  expect(bare).toBe('border-color: var(--border)');
  for (const [utility, colour] of [
    ['border-error\\/40', 'color-mix(in oklab, var(--error) 40%, transparent)'],
    ['border-warning\\/50', 'color-mix(in oklab, var(--warning) 50%, transparent)'],
    ['border-border-bright', 'var(--border-bright)'],
    ['border-destructive\\/40', 'color-mix(in oklab, var(--destructive) 40%, transparent)'],
  ]) {
    const block = css.slice(css.indexOf(`.${utility} {`)).split(/\n {2}\}/)[0];
    expect(block).toContain(`border-color: ${colour};`);
  }

  // happy-dom keeps no @layer block, so the style rules it lists are the unlayered ones, and those
  // beat every utility whatever their selector (#7171).
  const { document } = new Window();
  document.head.innerHTML = `<style>${css}</style>`;
  document.body.innerHTML = '<div></div><div class="console-root"><div></div></div>';
  const plain = [...document.querySelectorAll('div:not(.console-root)')];
  const unlayered = [...document.styleSheets[0].cssRules].filter(
    (rule): rule is CSSStyleRule => rule instanceof CSSStyleRule
  );
  expect(unlayered.map(rule => rule.selectorText)).toContain('.console-root');
  expect(
    unlayered
      .filter(rule => Array.from(rule.style).some(property => property?.startsWith('border')))
      .filter(rule => plain.some(element => element.matches(rule.selectorText)))
      .map(rule => rule.cssText)
  ).toEqual([]);
});
