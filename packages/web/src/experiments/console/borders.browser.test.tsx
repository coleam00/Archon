// @archon-test-scheduled
/**
 * Border colours as a browser resolves them from the stylesheet the console ships. An
 * unlayered or later-layered border reset beats every Tailwind border utility, whatever its
 * selector (#7171), and only a real cascade shows which declaration wins. Each case compares an
 * element's computed border colour with a probe whose inline border names the expected token,
 * in the same page, so no token value is restated here.
 */
import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { ActiveRunCard } from './components/ActiveRunCard';
import { activeRuns } from './components/run-views.test-fixtures';
import { compileConsoleStylesheet } from './console-stylesheet.test-helpers';

interface BorderCase {
  name: string;
  /** Markup holding one element marked `data-subject`. */
  html: string;
  /** The CSS colour the subject's top border should compute to. */
  expected: string;
  inConsole: boolean;
}

const quietCard = renderToStaticMarkup(
  <MemoryRouter>
    <ActiveRunCard run={activeRuns().quietRun} expanded={false} />
  </MemoryRouter>
).replace('data-run-id=', 'data-subject data-run-id=');

const CASES: BorderCase[] = [
  {
    name: 'a status border utility in the console',
    html: '<div data-subject class="border border-error/40"></div>',
    expected: 'color-mix(in oklab, var(--error) 40%, transparent)',
    inConsole: true,
  },
  {
    name: 'a bare border in the console',
    html: '<div data-subject class="border"></div>',
    expected: 'var(--border)',
    inConsole: true,
  },
  {
    name: 'the bright border the Forge header uses',
    html: '<div data-subject class="border border-border-bright"></div>',
    expected: 'var(--border-bright)',
    inConsole: true,
  },
  {
    name: 'a quiet run card',
    html: quietCard,
    expected: 'color-mix(in oklab, var(--warning) 50%, transparent)',
    inConsole: true,
  },
  {
    name: 'a workflow builder handle',
    html: '<div class="react-flow dark"><div data-subject class="react-flow__handle"></div></div>',
    expected: 'var(--border)',
    inConsole: true,
  },
  {
    name: 'the login error box, outside the console',
    html: '<div data-subject class="border border-destructive/40"></div>',
    expected: 'color-mix(in oklab, var(--destructive) 40%, transparent)',
    inConsole: false,
  },
  {
    name: 'a bare border outside the console',
    html: '<div data-subject class="border"></div>',
    expected: 'var(--border)',
    inConsole: false,
  },
];

function chrome(): string {
  const found =
    process.env.CHROME_PATH ??
    Bun.which('google-chrome') ??
    Bun.which('chromium') ??
    Bun.which('chromium-browser') ??
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (Bun.file(found).size === 0) throw new Error('No Chrome found: set CHROME_PATH');
  return found;
}

test('border utilities win in the console, and a bare border keeps its scope border token', async () => {
  const classes = new Set<string>();
  for (const { html } of CASES) {
    for (const [, list] of html.matchAll(/class="([^"]*)"/g)) {
      for (const name of list.split(/\s+/)) classes.add(name);
    }
  }
  const css = (await compileConsoleStylesheet()).build([...classes]);
  const cases = CASES.map(({ html, expected, inConsole }, i) => {
    const pair = `<div data-case="${String(i)}">${html}<div data-probe style="border: 1px solid ${expected}"></div></div>`;
    return inConsole ? `<div class="console-root">${pair}</div>` : pair;
  }).join('');
  // The page writes each pair's computed colours into the DOM that --dump-dom prints.
  const page = `<!doctype html><html><head><style>${css}</style></head><body>${cases}
<script>
const result = document.createElement('pre');
result.id = 'result';
result.textContent = JSON.stringify(
  [...document.querySelectorAll('[data-case]')].map(c => [
    getComputedStyle(c.querySelector('[data-subject]')).borderTopColor,
    getComputedStyle(c.querySelector('[data-probe]')).borderTopColor,
  ])
);
document.body.append(result);
</script></body></html>`;

  // A data URL leaves nothing to clean up; headless Chrome runs on a throwaway profile.
  const run = Bun.spawnSync([
    chrome(),
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--dump-dom',
    `data:text/html;base64,${Buffer.from(page).toString('base64')}`,
  ]);
  const json = /<pre id="result">(.*?)<\/pre>/s.exec(run.stdout.toString())?.[1];
  if (json === undefined) throw new Error(`Chrome printed no result: ${run.stderr.toString()}`);
  const resolved = JSON.parse(json) as [string, string][];
  expect(resolved).toHaveLength(CASES.length);
  expect(resolved.map(([actual], i) => [CASES[i].name, actual])).toEqual(
    resolved.map(([, probe], i) => [CASES[i].name, probe])
  );
});
