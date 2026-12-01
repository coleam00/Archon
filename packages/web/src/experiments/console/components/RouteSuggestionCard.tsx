import { useState, type ReactElement } from 'react';
import { Link } from 'react-router';
import type { ConversationSummary } from '../primitives/conversation';
import { runDetailPath } from '../primitives/run';
import { shortRunId } from '../lib/format';
import { errorDetail } from '../lib/http';
import { dismissRouteSuggestion, getRouteSuggestion } from '../skills/projects';
import { set, useEntity } from '../store/cache';
import { K } from '../store/keys';

export function RouteSuggestionCard({
  projectId,
  conversations,
  activeConversationId,
  onOpenConversation,
}: {
  projectId: string;
  conversations: ConversationSummary[];
  activeConversationId: string | null;
  onOpenConversation: (conversationId: string) => void;
}): ReactElement | null {
  const key = K.routeSuggestion(projectId);
  const {
    data: suggestion,
    error,
    refetch,
  } = useEntity(key, () => getRouteSuggestion(projectId), {
    revalidateOnSubscribe: true,
  });
  const [saving, setSaving] = useState(false);
  const [dismissError, setDismissError] = useState<string | null>(null);
  if (error) {
    return (
      <p className="mt-3 text-xs text-text-secondary">
        Couldn’t load routing suggestions.{' '}
        <button type="button" className="underline" onClick={refetch}>
          Retry
        </button>
      </p>
    );
  }
  if (!suggestion) return null;
  const { label, workflowName, cases } = suggestion;
  const chats = new Map(conversations.map(chat => [chat.databaseId, chat]));

  async function dismiss(): Promise<void> {
    if (!suggestion) return;
    setSaving(true);
    setDismissError(null);
    try {
      await dismissRouteSuggestion(projectId, suggestion);
      set(key, null);
    } catch (err) {
      setDismissError(errorDetail(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <aside
      aria-label="Routing suggestion"
      className="mt-4 space-y-2 break-words rounded border border-border bg-surface-inset p-4 text-sm text-text-secondary"
    >
      <p>
        Archon found no workflow for {cases.length} requests labelled{' '}
        <strong className="text-text-primary">{label}</strong>. Each led to a completed{' '}
        <code>{workflowName}</code> run with an approval. Add this task to its routing description?
      </p>
      <details>
        <summary className="cursor-pointer">Review {cases.length} cases</summary>
        <ul className="mt-1 space-y-1 pl-4">
          {cases.map(({ missId, runId, conversationId }) => {
            const chat = chats.get(conversationId);
            return (
              <li key={missId} className="flex flex-wrap gap-x-3">
                <Link className="underline" to={runDetailPath({ id: runId, projectId })}>
                  Run {shortRunId(runId)}
                </Link>
                {chat !== undefined &&
                  (chat.id === activeConversationId ? (
                    <span>Current chat</span>
                  ) : (
                    <button
                      type="button"
                      className="underline"
                      aria-label={`Open chat for run ${shortRunId(runId)}`}
                      onClick={() => onOpenConversation(chat.id)}
                    >
                      Open chat
                    </button>
                  ))}
              </li>
            );
          })}
        </ul>
      </details>
      <details>
        <summary className="cursor-pointer">Preview edit</summary>
        <p className="mt-1 pl-4">
          Suggested addition to the description of <code>{workflowName}</code>
        </p>
        <blockquote className="ml-4 border-l-2 border-border pl-3 text-text-primary">
          Use this workflow for requests such as “{label}”.
        </blockquote>
      </details>
      <button
        type="button"
        disabled={saving}
        className="text-xs underline disabled:opacity-60"
        onClick={() => void dismiss()}
      >
        Dismiss
      </button>
      {dismissError !== null ? (
        <p role="alert" className="text-xs text-error">
          Couldn’t dismiss this suggestion. {dismissError}
        </p>
      ) : null}
    </aside>
  );
}
