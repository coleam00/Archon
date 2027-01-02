import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { CSSConditionRule, type CSSRule, CSSStyleRule, type Element, Window } from 'happy-dom';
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

/** Every rule that matches `element` and sets a border colour, as `<layer or condition> <rule>`. */
function borderColourRules(
  rules: Iterable<CSSRule>,
  element: Element,
  within = 'no layer'
): string[] {
  return [...rules].flatMap(rule => {
    if (rule instanceof CSSConditionRule) {
      return borderColourRules(rule.cssRules, element, rule.conditionText);
    }
    if (!(rule instanceof CSSStyleRule) || !element.matches(rule.selectorText)) return [];
    const colours = Array.from(rule.style)
      .filter((property): property is string => property?.startsWith('--sets-') === true)
      .map(property => `${property.slice(7)}: ${rule.style.getPropertyValue(property)}`);
    return colours.length === 0 ? [] : [`${within} ${rule.selectorText} { ${colours.join('; ')} }`];
  });
}

test('border colour utilities win in the console, and a bare border keeps its scope border token', async () => {
  const mix = (token: string, percent: number): string =>
    `color-mix(in oklab, var(--${token}) ${String(percent)}%, transparent)`;
  const samples = [
    { inConsole: true, utility: 'border-error/40', colour: mix('error', 40) },
    { inConsole: true, utility: 'border-warning/50', colour: mix('warning', 50) },
    { inConsole: true, utility: 'border-border-bright', colour: 'var(--border-bright)' },
    { inConsole: true },
    { inConsole: false, utility: 'border-destructive/40', colour: mix('destructive', 40) },
    { inConsole: false },
  ];
  const css = (await compileConsoleStylesheet()).build([
    'border',
    ...samples.flatMap(({ utility }) => utility ?? []),
  ]);
  const layers = [...css.matchAll(/@layer ([^{;]+)/g)].flatMap(([, names]) =>
    names.split(',').map(name => name.trim())
  );
  expect(layers.indexOf('utilities')).toBeGreaterThan(layers.indexOf('base'));

  // happy-dom drops @layer blocks, the declarations of a rule that nests an at-rule, and colours
  // it cannot read, such as color-mix. So nested conditions count as met, each layer becomes a
  // media block of the same name, and what sets a border colour becomes a custom property, which
  // happy-dom keeps as written.
  const readable = css
    .replace(/@(?:supports|media)[^{}]*\{([^{}]*)\}/g, '$1')
    .replace(/@layer ([^{;]*)\{/g, '@media $1{')
    .replace(
      /(?<=[{;]\s*)border(-(top|right|bottom|left|block|inline)(-(start|end))?)?(-color)?(?=:)/g,
      '--sets-$&'
    );
  const { document } = new Window();
  document.head.innerHTML = `<style>${readable}</style>`;
  for (const { inConsole, utility, colour } of samples) {
    document.body.innerHTML = `<div class="${inConsole ? 'console-root' : ''}"><div data-subject class="border ${utility ?? ''}"></div></div>`;
    const subject = document.querySelector('[data-subject]');
    if (subject === null) throw new Error('the sample did not render');
    // Any other rule here could win over the utility or the default, as an unlayered one did in
    // #7171. The first is Tailwind's own reset, which the default follows in the same layer.
    expect(borderColourRules(document.styleSheets[0].cssRules, subject).slice(1)).toEqual([
      ...(utility ? [`utilities .${utility.replace('/', '\\/')} { border-color: ${colour} }`] : []),
      'base * { border-color: var(--border) }',
    ]);
  }
});
