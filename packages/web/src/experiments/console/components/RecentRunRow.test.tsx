import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { toRun } from '../primitives/run';
import { detailFixture } from '../primitives/run.test-fixtures';
import { RecentRunRow } from './RecentRunRow';

/**
 * The text of the element rendered just before the workflow name, where the row puts its item
 * key; null when there is no such element.
 */
function beforeWorkflowName(itemKey: string | null): string | null {
  const run = toRun({ ...detailFixture.run, item_key: itemKey });
  const document = new Window().document;
  document.body.innerHTML = renderToStaticMarkup(
    <MemoryRouter>
      <RecentRunRow run={run} />
    </MemoryRouter>
  );
  const name = [...document.body.querySelectorAll('span')].find(
    span => span.childElementCount === 0 && span.textContent === detailFixture.run.workflow_name
  );
  if (name === undefined) throw new Error('row rendered no workflow name');
  const before = name.previousElementSibling;
  return before === null ? null : before.textContent;
}

test('a run on an item shows its whole key, however long', () => {
  const long = `owner/${'r'.repeat(120)}#1`;
  expect(beforeWorkflowName(long)).toBe(long);
});

test('a run on no item shows nothing in its place', () => {
  expect(beforeWorkflowName(null)).toBeNull();
});
