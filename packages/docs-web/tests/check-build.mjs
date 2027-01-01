import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { commit, searchItems } from './github-fixture.mjs';
const root = new URL('../dist/plugins/', import.meta.url);
const index = readFileSync(new URL('index.html', root), 'utf8');
// Index cards in rendered order, keyed by the plugin id their heading links to.
const cards = [...index.matchAll(/<article([^>]*)>([\s\S]*?)<\/article>/g)].map(
  ([, attributes, html]) => ({
    id: html.match(/href="\/plugins\/(.+?)\/"/)[1],
    dataset: Object.fromEntries(
      [...attributes.matchAll(/data-([a-z]+)="([^"]*)"/g)].map(([, key, value]) => [key, value])
    ),
    html,
  })
);
const ids = [
  'test-author/test-pack',
  'test-author/test-pack/packs/second',
  'test-author/untagged-pack',
  'test-author/archived-forge',
];
// What github-preload.mjs reports to have been installed.
const installs = { 'test-author/test-pack': 1204, 'test-author/archived-forge': 1 };
// Rendered (and no-JS) order is most recently pushed first.
assert.deepEqual(
  cards.map(card => card.id),
  ids
);
for (const id of ids) {
  const page = readFileSync(new URL(`${id}/index.html`, root), 'utf8');
  const card = cards.find(entry => entry.id === id);
  const { stargazers_count, pushed_at } = searchItems[id.split('/').slice(0, 2).join('/')];
  const kind = id.endsWith('/archived-forge') ? 'forge' : 'workflow-pack';
  // Sorting and filtering read these; no plugin in the fixture is official.
  assert.deepEqual(card.dataset, {
    official: 'false',
    kind,
    name: { 'test-author/untagged-pack': 'automation-kit', 'test-author/archived-forge': 'example-forge' }[id] ?? 'review-kit',
    stars: String(stargazers_count),
    pushed: pushed_at,
    installs: String(installs[id] ?? 0),
  });
  const label = { 1204: '1,204 installs', 1: '1 install' }[installs[id]];
  if (label) {
    assert.match(card.html, new RegExp(`<b[^>]*>${label}</b>`));
    assert.ok(page.includes(`${label} in the past year`));
  } else {
    // No count is not a zero: it can also mean nobody who reports telemetry added it.
    assert.doesNotMatch(card.html, /\d installs?</);
    assert.ok(!page.includes('in the past year'));
  }
  const pushed = new RegExp(`<time datetime="${pushed_at}"[^>]*>${pushed_at.slice(0, 10)}</time>`);
  const installable = !id.endsWith('/untagged-pack');
  const tag = id.endsWith('/untagged-pack') ? 'No tags published' : 'v1.0.0';
  for (const html of [card.html, page]) {
    assert.match(html, pushed);
    // An install that would be refused is not offered.
    assert.equal(html.includes(`archon plugin add ${id}`), installable);
    assert.equal(html.includes("Can't be installed") || html.includes('Can&#39;t be installed'), !installable);
    // The trust boundary is on every listing that is not official.
    assert.ok(html.includes('Community · unvetted'));
    assert.ok(!html.includes('tag-official'));
  }
  assert.match(card.html, new RegExp(`<b[^>]*>${stargazers_count}</b> repo stars`));
  // Astro adds scoped style classes to these elements, so match tags with any attributes.
  assert.match(page, new RegExp(`Repository stars</dt><dd[^>]*>${stargazers_count}</dd>`));
  assert.ok(page.includes(tag));
  // The page carries a visitor past the install: use it, update it, remove it.
  assert.equal(page.includes(`archon plugin update ${id}`), installable);
  assert.ok(page.includes(`archon plugin remove ${id}`));
  assert.equal(page.includes('Linux (x64)'), kind === 'forge');
  if (!installable) {
    assert.match(page, /accepts Archon &gt;=0\.11\.0 &lt;0\.12\.0/);
    assert.ok(page.includes(`archon plugin check ${id}`));
  } else assert.match(
    page,
    kind === 'forge'
      ? /archon forge check --data/
      : /archon workflow run --workflow test-author\/(automation|review)-kit:review --project/
  );
  assert.ok(page.includes(commit));
  assert.ok(page.includes('Read the README'));
  assert.ok(page.includes('runs code as your user'));
}
assert.ok(index.includes('runs code as your user'));
// The shelf appears only when a plugin is official.
assert.ok(!index.includes('Official Archon plugins'));

// Run the shipped sort script against the rendered cards. The context offers only `document`
// and a fetch spy, so any runtime call (fetch or another browser API) fails this check.
const sortScript = [...index.matchAll(/<script type="module">([\s\S]*?)<\/script>/g)]
  .map(([, code]) => code)
  .find(code => code.includes('#plugin-sort'));
assert.ok(sortScript, 'sort script is emitted on the index');
let order = cards;
let onChange;
const select = { value: 'updated', addEventListener: (_type, handler) => (onChange = handler) };
const list = {
  querySelectorAll: () => cards,
  append: (...nodes) => {
    order = nodes;
  },
};
const requests = [];
runInNewContext(sortScript, {
  document: { querySelector: () => select, querySelectorAll: () => [list] },
  fetch: url => requests.push(url),
});
assert.ok(index.includes('Most installed'));
for (const [value, expected] of [
  ['installs', [ids[0], ids[3], ids[1], ids[2]]],
  ['stars', [ids[0], ids[1], ids[3], ids[2]]],
  ['name', [ids[2], ids[3], ids[0], ids[1]]],
  ['updated', ids],
]) {
  select.value = value;
  onChange();
  assert.deepEqual(
    order.map(card => card.id),
    expected,
    `sort by ${value}`
  );
}
assert.deepEqual(requests, []);

// `archon plugin search` reads this file; the page and the file list the same plugins.
const catalog = JSON.parse(readFileSync(new URL('catalog.json', root), 'utf8'));
assert.equal(catalog.schemaVersion, 1);
assert.deepEqual(catalog.plugins.map(plugin => plugin.id).sort(), [...ids].sort());
assert.deepEqual(
  catalog.plugins.find(plugin => plugin.id === 'test-author/archived-forge'),
  {
    id: 'test-author/archived-forge',
    kind: 'forge',
    name: 'example-forge',
    description: 'Example forge',
    official: false,
    archived: true,
    archon: null,
    problems: [],
    pushedAt: '2024-02-01T00:00:00Z',
  }
);

assert.ok(!index.includes('test-author/invalid-pack'));
assert.ok(!existsSync(new URL('test-author/invalid-pack/index.html', root)));
assert.ok(index.includes('&lt;script&gt;'));
assert.ok(!index.includes('<script>alert(1)</script>'));
assert.ok(
  readFileSync(new URL('test-author/archived-forge/index.html', root), 'utf8').includes(
    'archon-forge-example'
  )
);

// `archon update` reads this file; the upgrading index and the file list the same pages.
const upgrading = new URL('../upgrading/', root);
const { pages } = JSON.parse(readFileSync(new URL('pages.json', upgrading), 'utf8'));
assert.ok(pages.length > 0);
const listed = [
  ...readFileSync(new URL('index.html', upgrading), 'utf8').matchAll(
    /<li><a href="(\/upgrading\/[^"]+)">/g
  ),
].map(([, path]) => `https://archon.diy${path}`);
assert.deepEqual(
  pages.map(page => page.url),
  listed
);
for (const { url } of pages)
  assert.ok(existsSync(new URL(`..${new URL(url).pathname}index.html`, root)), url);
console.log('Mocked plugin index, detail pages and upgrading list passed');
