/** The run action controls sit inside run cards and rows, which open their run on a click. */
import { expect, test } from 'bun:test';
import { act } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { installDom } from '../factory/test-dom.test-helpers';

const { mount } = await installDom();
// Loaded after the window exists: react-dom reads it when it loads.
const { AbandonButton, ActionFeedback, ResumeButton } = await import('./RunActionButtons');

function Where(): string {
  return useLocation().pathname;
}

test('Resume, Abandon and the link to the run in the way act without the card opening its run', async () => {
  let acted = 0;
  let cardOpened = 0;
  const { container, unmount } = await mount(
    <MemoryRouter initialEntries={['/console']}>
      <div onClick={() => (cardOpened += 1)}>
        <ResumeButton busy={null} onClick={() => (acted += 1)} />
        <AbandonButton busy={null} onClick={() => (acted += 1)} />
        <ActionFeedback
          notice={null}
          error="Another run holds the checkout."
          resumeRefused={{ holderRunId: 'holder-run', closed: false }}
        />
      </div>
      <Routes>
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>
  );
  try {
    for (const element of container.querySelectorAll('button, a'))
      await act(async () => (element as HTMLElement).click());
    expect([acted, cardOpened]).toEqual([2, 0]);
    expect(container.textContent).toContain('/console/r/holder-run');
  } finally {
    await unmount();
  }
});
