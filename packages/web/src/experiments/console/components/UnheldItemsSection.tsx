/**
 * Unheld attention items shown in the operator seat (#6028): work waiting on an operator with
 * no run currently holding it (`next_member_ready`, `stale_ready`, `stopped`, `overdue_wait`,
 * `refused_start`, `preparation_lost`, `unreadable_start`).
 */
import type { ReactElement } from 'react';
import { Link } from 'react-router';
import { runDetailPath, type UnheldAttentionItem } from '../primitives/run';
import { shortRunId } from '../lib/format';

function kindLabel(kind: UnheldAttentionItem['kind']): string {
  switch (kind) {
    case 'next_member_ready':
      return 'Next member ready';
    case 'stale_ready':
      return 'Stale ready';
    case 'stopped':
      return 'Stopped';
    case 'overdue_wait':
      return 'Overdue wait';
    case 'refused_start':
      return 'Start refused';
    case 'preparation_lost':
      return 'Preparation lost';
    case 'unreadable_start':
      return 'Unreadable start';
  }
}

function nextMemberDetails(
  item: Extract<UnheldAttentionItem, { kind: 'next_member_ready' }>
): ReactElement {
  const readings = Object.entries(item.reading).map(([key, val]) => `${key}=${String(val)}`);
  return (
    <div className="mt-2 flex flex-col gap-1.5 text-sm text-text-primary">
      <p>
        Ready to start{item.parentItem ? ` under ${item.parentItem.key}` : ''}.
        {item.waitedOn.length > 0
          ? ` Waited on: ${item.waitedOn.map(dep => `${dep.itemKey} (${dep.status})`).join(', ')}.`
          : ''}
      </p>
      {readings.length > 0 ? (
        <p className="font-mono text-console-11 text-text-secondary">{readings.join(' · ')}</p>
      ) : null}
      <p className="font-mono text-console-11 text-text-primary">{item.startCommand}</p>
    </div>
  );
}

function stoppedDetails(item: Extract<UnheldAttentionItem, { kind: 'stopped' }>): ReactElement {
  const detail = item.failed?.error ?? item.summary;
  return (
    <p className="mt-2 text-sm text-text-primary">
      {item.stoppedIn.workflow}
      {item.stoppedIn.outcome ? ` (${item.stoppedIn.outcome})` : ''}
      {detail ? `: ${detail}` : ''}
    </p>
  );
}

function unheldDetails(item: UnheldAttentionItem): ReactElement {
  switch (item.kind) {
    case 'next_member_ready':
      return nextMemberDetails(item);
    case 'stale_ready':
      return (
        <div className="mt-2 flex flex-col gap-1 text-sm text-text-primary">
          <p>
            Last completed run <span className="font-mono">{shortRunId(item.lastRun.runId)}</span> (
            {item.lastRun.workflow}) precedes merged siblings:{' '}
            {item.mergedSiblings.map(sibling => sibling.itemKey).join(', ')}.
          </p>
        </div>
      );
    case 'stopped':
      return stoppedDetails(item);
    case 'overdue_wait':
      return (
        <p className="mt-2 text-sm text-text-primary">
          Wait from{' '}
          <Link
            className="font-mono underline"
            to={runDetailPath({
              id: item.waitingIn.runId,
              projectId: item.project?.codebaseId ?? null,
            })}
          >
            {shortRunId(item.waitingIn.runId)}
          </Link>{' '}
          ({item.waitingIn.workflow}) for{' '}
          {item.waits.map(wait => `${wait.event} (${wait.about})`).join(', ')} is overdue since{' '}
          {item.deadline}.
        </p>
      );
    case 'refused_start':
      return (
        <p className="mt-2 text-sm text-text-primary">
          {item.start.workflow ?? 'Workflow'} ({item.start.bindingId}): {item.start.reason}
        </p>
      );
    case 'preparation_lost':
      return (
        <p className="mt-2 text-sm text-text-primary">
          {item.start.workflow ?? 'Workflow'} ({item.start.bindingId}): preparation{' '}
          {item.start.receiptId} lost owner
        </p>
      );
    case 'unreadable_start':
      return (
        <div className="mt-2 flex flex-col gap-1 text-sm text-text-primary">
          <p>
            Queued start on {item.start.resource} ({item.start.hostId}) is unreadable (
            {String(item.start.behind)} behind)
          </p>
          <p className="font-mono text-console-11 text-text-secondary">
            archon trigger withdraw {item.start.requestId}
          </p>
        </div>
      );
  }
}

export interface UnheldItemsSectionProps {
  items: readonly UnheldAttentionItem[];
  showProject: boolean;
}

export function UnheldItemsSection({
  items,
  showProject,
}: UnheldItemsSectionProps): ReactElement | null {
  if (items.length === 0) return null;
  return (
    <>
      {items.map(item => (
        <article
          key={item.ref}
          data-unheld-ref={item.ref}
          className="relative shrink-0 overflow-hidden rounded border border-border bg-surface px-4 py-3"
        >
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="shrink-0 text-console-10 font-semibold uppercase tracking-console-label text-warning">
              {kindLabel(item.kind)}
            </span>
            {item.item !== undefined ? (
              <>
                <span className="mx-1 h-3 w-px shrink-0 bg-border" aria-hidden />
                <span className="font-mono text-console-11 text-text-primary">{item.item.key}</span>
                {item.item.title ? (
                  <span className="truncate text-sm text-text-primary">{item.item.title}</span>
                ) : null}
              </>
            ) : null}
            {showProject && item.project !== undefined && item.project !== null ? (
              <span className="truncate text-console-11 text-text-secondary">
                · {item.project.name}
              </span>
            ) : null}
            <span className="ml-auto font-mono text-console-11 text-text-tertiary">
              r{String(item.revision)}
            </span>
          </div>
          {unheldDetails(item)}
        </article>
      ))}
    </>
  );
}
