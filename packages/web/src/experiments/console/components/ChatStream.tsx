import { Fragment, type ReactElement } from 'react';
import { MessageItem } from './MessageItem';
import { ToolCallItem } from './ToolCallItem';
import { ConsoleWorkflowResultCard } from './ConsoleWorkflowResultCard';
import { isSystemCategory, type Message } from '../primitives/message';

interface ChatStreamProps {
  messages: Message[];
  /**
   * When false (default) the chat reads like a conversation: only user/assistant
   * prose, no raw tool-call cards, no framework/system rows. The "agent is
   * working" indicator stands in for tool activity. When true (toggled from that
   * indicator) the full trace is revealed inline.
   */
  showTools?: boolean;
}

/**
 * Message-only stream for the chat view. A pure chat has no RunEvent[] to merge
 * (unlike RunStream); each message renders as a MessageItem. Tool calls and
 * framework chatter are hidden by default to keep the chat conversational.
 *
 * Wrap in <StreamContextProvider> upstream (ChatPage) so StreamCard timestamps
 * resolve — pass runStartedAt: null for wall-clock display.
 */
export function ChatStream({ messages, showTools = false }: ChatStreamProps): ReactElement {
  // Two kinds of message that `isSystemCategory` sweeps up (the `workflow_` prefix) are the
  // conversation's own: a run's result card, and what it is told of a start (started, queued,
  // not yet prepared), which is all it shows of one when the reply that asked for it fails.
  // Other `workflow_*` narration stays suppressed.
  const visible = showTools
    ? messages
    : messages.filter(
        m =>
          m.category === 'workflow_result' ||
          m.category === 'workflow_dispatch_status' ||
          (!isSystemCategory(m.category) && m.content.trim().length > 0)
      );

  return (
    <div className="flex flex-col gap-3.5">
      {visible.map(message => {
        const hasMessageBody = message.content.trim().length > 0 || message.error !== null;
        return (
          <Fragment key={message.id}>
            {message.category === 'chat_interrupted' ? (
              <p className="pl-10 font-mono text-console-11 text-text-tertiary">Response stopped</p>
            ) : message.category === 'workflow_result' && message.workflowResult !== null ? (
              <ConsoleWorkflowResultCard
                runId={message.workflowResult.runId}
                workflowName={message.workflowResult.workflowName}
                summary={message.content}
              />
            ) : hasMessageBody ? (
              <MessageItem message={message} />
            ) : null}
            {showTools
              ? message.toolCalls.map((call, i) => (
                  <ToolCallItem
                    key={`${message.id}:tool:${i.toString()}`}
                    call={call}
                    timestamp={message.timestamp}
                  />
                ))
              : null}
          </Fragment>
        );
      })}
    </div>
  );
}
