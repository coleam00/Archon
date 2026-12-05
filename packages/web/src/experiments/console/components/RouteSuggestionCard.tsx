import { useState, type ReactElement } from 'react';
import { AgentBriefPreview } from './AgentBriefPreview';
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
  projectPath,
  conversations,
  activeConversationId,
  onOpenConversation,
}: {
  projectId: string;
  projectPath: string | undefined;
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
  const { label } = suggestion;
  const cases =
    suggestion.kind === 'route'
      ? suggestion.cases.map(c => ({ ...c, runs: [{ id: c.runId, workflow: null }] }))
      : suggestion.cases.map(c => ({
          ...c,
          runs: c.runIds.map((id, index) => ({ id, workflow: suggestion.workflowNames[index] })),
        }));
  const chats = new Map(conversations.map(chat => [chat.databaseId, chat]));

  async function dismiss(): Promise<void> {
    if (!suggestion) return;
    setSaving(true);
    setDismissError(null);
    try {
      await dismissRouteSuggestion(projectId, suggestion);
      set(key, null, { supersedePendingRead: true });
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
        <strong className="text-text-primary">{label}</strong>.{' '}
        {suggestion.kind === 'route' ? (
          <>
            Each led to a completed <code>{suggestion.workflowName}</code> run with an approval. Add
            this task to its routing description?
          </>
        ) : (
          <>
            Each took the same {suggestion.workflowNames.length} workflows in order, with an
            approval in the final run. Review a brief for an agent to handle the task?
          </>
        )}
      </p>
      <details>
        <summary className="cursor-pointer">Review {cases.length} cases</summary>
        <ul className="mt-1 space-y-1 pl-4">
          {cases.map(({ missId, runs, conversationId }, index) => {
            const chat = chats.get(conversationId);
            return (
              <li key={missId} className="flex flex-wrap items-baseline gap-x-3">
                {suggestion.kind === 'agent' && <span>Case {index + 1}</span>}
                <ol aria-label={`Runs for case ${index + 1}`} className="flex flex-wrap gap-x-1">
                  {runs.map(({ id, workflow }, step) => (
                    <li key={id}>
                      {step > 0 && <span aria-hidden="true">→ </span>}
                      <Link className="underline" to={runDetailPath({ id, projectId })}>
                        {workflow ?? 'Run'} {shortRunId(id)}
                      </Link>
                    </li>
                  ))}
                </ol>
                {chat !== undefined &&
                  (chat.id === activeConversationId ? (
                    <span>Current chat</span>
                  ) : (
                    <button
                      type="button"
                      className="underline"
                      aria-label={`Open chat for case ${index + 1}`}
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
      {suggestion.kind === 'route' ? (
        <details>
          <summary className="cursor-pointer">Preview edit</summary>
          <p className="mt-1 pl-4">
            Suggested addition to the description of <code>{suggestion.workflowName}</code>
          </p>
          <blockquote className="ml-4 border-l-2 border-border pl-3 text-text-primary">
            Use this workflow for requests such as “{label}”.
          </blockquote>
        </details>
      ) : (
        <AgentBriefPreview
          suggestion={suggestion}
          projectPath={projectPath}
          projectId={projectId}
        />
      )}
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
