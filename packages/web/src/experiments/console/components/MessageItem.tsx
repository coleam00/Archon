import type { ReactElement } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkBreaks from 'remark-breaks';
import rehypeHighlight from 'rehype-highlight';
import { AgentAvatar } from './AgentAvatar';
import { FileChip } from './FileChip';
import { formatClock } from '../lib/format';
import type { Message } from '../primitives/message';

interface MessageItemProps {
  message: Message;
  /**
   * `chat` (default) — Direction-B chat card. `log` — run-log styling
   * (design v3 .log-agent-card): violet left accent + mono body, no avatar.
   */
  variant?: 'chat' | 'log';
}

/**
 * Code by where it sits, since a class name does not tell a block from inline code: the
 * highlighter puts its own class first, and a block without a language has none. In a block, the
 * `pre` draws the frame, so the highlighter theme's padding and background are taken off.
 */
const CODE = [
  '[&_:not(pre)>code]:rounded [&_:not(pre)>code]:bg-surface-inset [&_:not(pre)>code]:px-1 [&_:not(pre)>code]:py-px',
  '[&_:not(pre)>code]:text-console-12 [&_:not(pre)>code]:text-text-primary',
  '[&_pre>code]:bg-transparent! [&_pre>code]:p-0!',
].join(' ');

const MD_COMPONENTS: Components = {
  a: ({ href, children }) => (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="underline decoration-text-tertiary/50 underline-offset-2 transition-colors hover:text-accent-bright hover:decoration-accent-bright"
    >
      {children}
    </a>
  ),
  h1: ({ children }) => (
    <h1 className="mt-2 mb-1.5 text-console-14 font-semibold text-text-primary">{children}</h1>
  ),
  h2: ({ children }) => (
    <h2 className="mt-2 mb-1 text-console-13 font-semibold text-text-primary">{children}</h2>
  ),
  h3: ({ children }) => (
    <h3 className="mt-1.5 mb-0.5 text-console-12 font-semibold uppercase tracking-wider text-text-secondary">
      {children}
    </h3>
  ),
  p: ({ children }) => <p className="my-1 leading-relaxed">{children}</p>,
  ul: ({ children }) => (
    <ul className="my-1 ml-5 list-disc space-y-0.5 marker:text-text-tertiary">{children}</ul>
  ),
  ol: ({ children }) => (
    <ol className="my-1 ml-5 list-decimal space-y-0.5 marker:text-text-tertiary">{children}</ol>
  ),
  li: ({ children }) => <li className="leading-relaxed">{children}</li>,
  pre: ({ children }) => (
    <pre className="my-2 overflow-x-auto rounded border border-border bg-surface-inset p-2 text-console-12 leading-relaxed text-text-primary">
      {children}
    </pre>
  ),
  blockquote: ({ children }) => (
    <blockquote className="my-1 border-l-2 border-border pl-2 text-text-secondary">
      {children}
    </blockquote>
  ),
};

/** A message's markdown body. `log` is the run log's mono styling. */
export function MessageMarkdown({ content, log }: { content: string; log: boolean }): ReactElement {
  return (
    <div
      className={`${CODE} ${
        log
          ? 'max-w-none font-mono text-console-12 leading-[1.7] text-text-secondary'
          : 'max-w-none text-console-15 leading-[1.62] text-text-primary'
      }`}
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkBreaks]}
        rehypePlugins={[rehypeHighlight]}
        components={MD_COMPONENTS}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}

const ERROR_BLOCK = (msg: string): ReactElement => (
  <div className="mt-2 rounded border border-error/40 bg-error/10 px-2 py-1.5 font-mono text-console-12 text-error">
    {msg}
  </div>
);

/**
 * Direction-B chat row. Role-branched:
 *  - `user` → meta line + right-aligned outlined-magenta bubble (all lengths).
 *  - `assistant` → meta line + 30px gradient-ring avatar + soft
 *    surface-elevated card containing the markdown body.
 */
export function MessageItem({ message, variant = 'chat' }: MessageItemProps): ReactElement {
  const content = message.content.trim();
  const clock = formatClock(message.timestamp);
  const log = variant === 'log';

  if (message.role === 'user') {
    return (
      <div className="flex flex-col items-end">
        <header className="mb-2 flex flex-row-reverse items-center gap-2.25 font-mono">
          <span
            className="rounded px-1.75 py-0.5 text-console-10 font-bold uppercase tracking-console-label"
            style={{
              color: 'var(--brand-magenta)',
              background: 'color-mix(in oklch, var(--brand-magenta), transparent 88%)',
            }}
          >
            You
          </span>
          <time
            dateTime={message.timestamp}
            title={clock}
            className="text-console-11 tracking-console-detail text-text-tertiary"
          >
            {clock}
          </time>
        </header>
        <div
          className="max-w-[76%] self-end rounded-xl rounded-br px-4.25 py-3.25 text-console-15 leading-[1.5] break-words"
          style={{
            background: 'color-mix(in oklch, var(--brand-magenta), transparent 94%)',
            border: '1px solid color-mix(in oklch, var(--brand-magenta), transparent 50%)',
            color: 'color-mix(in oklch, white, var(--brand-magenta) 12%)',
            boxShadow: '0 0 0 4px color-mix(in oklch, var(--brand-magenta), transparent 95%)',
          }}
        >
          {content}
        </div>
        {message.files.length > 0 ? (
          <div className="mt-2 flex max-w-[76%] flex-wrap justify-end gap-1.5">
            {message.files.map((file, index) => (
              // Two files can share a name, and a sent message's files never change.
              <FileChip key={index} name={file.name} size={file.size} />
            ))}
          </div>
        ) : null}
        {message.error !== null ? ERROR_BLOCK(message.error.message) : null}
      </div>
    );
  }

  return (
    <div className="flex flex-col">
      <header className="mb-2 flex items-center gap-2.25 font-mono">
        <span
          className="rounded px-1.75 py-0.5 text-console-10 font-bold uppercase tracking-console-label"
          style={{
            color: 'var(--brand-teal)',
            background: 'color-mix(in oklch, var(--brand-teal), transparent 88%)',
          }}
        >
          Agent
        </span>
        <time
          dateTime={message.timestamp}
          title={clock}
          className="text-console-11 tracking-console-detail text-text-tertiary"
        >
          {clock}
        </time>
      </header>
      <div className="flex max-w-full items-start gap-3.25">
        {log ? null : (
          <div className="shrink-0">
            <AgentAvatar size={30} />
          </div>
        )}
        <div className="min-w-0 flex-1">
          <div
            className="rounded-console-12 border bg-[color:var(--surface-elevated)] px-4 py-3.5"
            style={
              log
                ? {
                    borderColor: 'var(--border)',
                    borderLeft: '3px solid var(--brand-violet)',
                  }
                : { borderColor: 'var(--border)' }
            }
          >
            {content.length > 0 ? <MessageMarkdown content={content} log={log} /> : null}
            {message.error !== null ? ERROR_BLOCK(message.error.message) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
