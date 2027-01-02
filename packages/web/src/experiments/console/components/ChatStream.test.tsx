import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChatStream } from './ChatStream';
import { StreamContextProvider } from '../lib/stream-context';
import type { Message } from '../primitives/message';

const message = (overrides: Partial<Message> = {}): Message => ({
  id: 'm1',
  role: 'assistant',
  content: '',
  timestamp: '2026-10-02T10:00:00.000Z',
  toolCalls: [],
  error: null,
  files: [],
  category: null,
  dispatch: null,
  workflowResult: null,
  nodeText: null,
  engineNotice: false,
  ...overrides,
});

const render = (messages: Message[], showTools: boolean): string =>
  renderToStaticMarkup(
    <StreamContextProvider value={{ runStartedAt: '2026-10-02T09:59:00.000Z' }}>
      <ChatStream messages={messages} showTools={showTools} />
    </StreamContextProvider>
  );

describe('ChatStream empty messages', () => {
  test('an empty agent message does not render a bubble while its tool call remains visible', () => {
    const html = render(
      [
        message({
          toolCalls: [{ name: 'Bash', input: { command: 'x'.repeat(400) } }],
        }),
      ],
      true
    );

    expect(html).not.toContain('>Agent<');
    expect(html).toContain('>Tool<');
    expect(html).toContain('Bash');
    expect(html).toContain('aria-expanded="false"');
  });

  test('an agent message with text still renders its bubble', () => {
    expect(render([message({ content: 'working' })], true)).toContain('>Agent<');
  });

  test('an error-only agent message still renders its error', () => {
    expect(render([message({ error: { message: 'provider failed' } })], true)).toContain(
      'provider failed'
    );
  });
});

test("what a conversation is told of a start is shown without the trace; a run's narration is not", () => {
  const html = render(
    [
      message({ category: 'workflow_dispatch_status', content: 'Started **fix**, run r-1' }),
      message({ id: 'm2', category: 'workflow_status', content: 'starting workflow' }),
    ],
    false
  );

  expect(html).toContain('run r-1');
  expect(html).not.toContain('starting workflow');
});
