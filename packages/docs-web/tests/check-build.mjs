import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { commit, searchItems } from './github-fixture.mjs';
const root = new URL('../dist/plugins/', import.meta.url);
const index = readFileSync(new URL('index.html', root), 'utf8');
for (const id of [
  'test-author/test-pack',
  'test-author/test-pack/packs/second',
  'test-author/archived-forge',
  'test-author/untagged-pack',
]) {
  const page = readFileSync(new URL(`${id}/index.html`, root), 'utf8');
  const { stargazers_count, pushed_at } = searchItems[id.split('/').slice(0, 2).join('/')];
  assert.ok(index.includes(`data-id="${id}" data-stars="${stargazers_count}"`));
  for (const html of [index, page]) {
    // Astro adds scoped style classes to these elements, so match tags with any attributes.
    assert.match(html, new RegExp(`Repository stars</dt><dd[^>]*>${stargazers_count}</dd>`));
    assert.match(html, new RegExp(`<time datetime="${pushed_at}"[^>]*>${pushed_at.slice(0, 10)}</time>`));
    assert.ok(html.includes(`archon plugin add ${id}`));
    assert.ok(html.includes(commit));
    assert.ok(html.includes(id.endsWith('/untagged-pack') ? 'No tags published' : 'v1.0.0'));
    assert.ok(html.includes('Read on GitHub'));
  }
}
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
