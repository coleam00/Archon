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
  'test-author/untagged-pack',
  'test-author/archived-forge',
  'test-author/test-pack',
  'test-author/test-pack/packs/second',
];
// Rendered (and no-JS) order is by plugin name: automation-kit, example-forge, review-kit x2.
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
    stars: String(stargazers_count),
    pushed: pushed_at,
  });
  const pushed = new RegExp(`<time datetime="${pushed_at}"[^>]*>${pushed_at.slice(0, 10)}</time>`);
  const tag = id.endsWith('/untagged-pack') ? 'No tags published' : 'v1.0.0';
  for (const html of [card.html, page]) {
    assert.match(html, pushed);
    assert.ok(html.includes(`archon plugin add ${id}`));
    assert.ok(html.includes(tag));
    // The trust boundary is on every listing that is not official.
    assert.ok(html.includes('Community · unvetted'));
    assert.ok(!html.includes('tag-official'));
  }
  assert.match(card.html, new RegExp(`<b[^>]*>${stargazers_count}</b> on GitHub`));
  // Astro adds scoped style classes to these elements, so match tags with any attributes.
  assert.match(page, new RegExp(`Repository stars</dt><dd[^>]*>${stargazers_count}</dd>`));
  assert.ok(page.includes(commit));
  assert.ok(page.includes('Read on GitHub'));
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
const select = { value: 'name', addEventListener: (_type, handler) => (onChange = handler) };
const list = {
  querySelectorAll: () => cards,
  append: (...nodes) => {
    order = nodes;
  },
};
const requests = [];
runInNewContext(sortScript, {
  document: { querySelector: selector => ({ '#plugin-sort': select, '#plugin-list': list })[selector] },
  fetch: url => requests.push(url),
});
for (const [value, expected] of [
  ['stars', [ids[2], ids[3], ids[1], ids[0]]],
  ['pushed', [ids[2], ids[3], ids[0], ids[1]]],
  ['name', ids],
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

assert.ok(!index.includes('test-author/invalid-pack'));
assert.ok(!existsSync(new URL('test-author/invalid-pack/index.html', root)));
assert.ok(index.includes('&lt;script&gt;'));
assert.ok(!index.includes('<script>alert(1)</script>'));
assert.ok(
  readFileSync(new URL('test-author/archived-forge/index.html', root), 'utf8').includes(
    'archon-forge-example'
  )
);
console.log('Mocked plugin index and detail pages passed');
