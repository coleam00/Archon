import { describe, test, expect } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { ToolCallItem } from './ToolCallItem';
import type { InlineToolCall } from '../primitives/message';
import { StreamContextProvider } from '../lib/stream-context';

const render = (call: InlineToolCall): string =>
  renderToStaticMarkup(
    <StreamContextProvider value={{ runStartedAt: '2026-10-02T09:59:00.000Z' }}>
      <ToolCallItem call={call} timestamp="2026-10-02T10:00:00.000Z" />
    </StreamContextProvider>
  );

describe('ToolCallItem disclosure', () => {
  test('a call with detail to show is toggled by a native button', () => {
    const html = render({ name: 'Bash', input: 'x'.repeat(120) });
    expect(html).toContain('<button type="button" aria-expanded="false"');
  });

  test('a call with no input or output has nothing to toggle', () => {
    expect(render({ name: 'Bash', input: {} })).not.toContain('<button');
  });
});

describe('ToolCallItem variants', () => {
  const call: InlineToolCall = {
    name: 'Bash',
    input: { command: 'cd "C:/ws/task-1" && git status', description: 'Check the tree' },
    status: 'completed',
    durationMs: 850,
  };
  const renderVariant = (variant: 'chat' | 'log'): string =>
    renderToStaticMarkup(
      <StreamContextProvider value={{ runStartedAt: '2026-10-02T09:59:00.000Z' }}>
        <ToolCallItem
          call={call}
          timestamp="2026-10-02T10:00:00.000Z"
          variant={variant}
          knownPaths={[{ kind: 'worktree', path: 'C:/ws/task-1' }]}
        />
      </StreamContextProvider>
    );

  test('the chat row keeps its tag, name, argument preview and duration', () => {
    const html = renderVariant('chat');
    expect(html).toContain('Tool</span>');
    expect(html).toContain('command=&quot;cd &quot;C:/ws/task-1&quot; &amp;&amp; git status&quot;');
    expect(html).toContain('850ms');
    expect(html).toBe(render(call));
  });

  test('the log row leads with the description, then the command', () => {
    const html = renderVariant('log');
    expect(html.indexOf('Check the tree')).toBeLessThan(html.indexOf('git status'));
    expect(html).toContain('850 ms');
    expect(html).not.toContain('over 5 s');
  });

  test('a log row with no command shortens a long path argument to its token before cutting it', () => {
    // As Claude records a Read: the file's absolute path is the first argument.
    const worktree = 'C:/Users/operator/.archon/workspaces/owner/repo/worktrees/archon/task-1';
    const html = renderToStaticMarkup(
      <StreamContextProvider value={{ runStartedAt: '2026-10-02T09:59:00.000Z' }}>
        <ToolCallItem
          call={{ name: 'Read', input: { file_path: `${worktree}/src/server/index.ts` } }}
          timestamp="2026-10-02T10:00:00.000Z"
          variant="log"
          knownPaths={[{ kind: 'worktree', path: worktree }]}
        />
      </StreamContextProvider>
    );
    expect(html).toContain('‹worktree›</span>/src/server/index.ts&quot;');
  });
});
