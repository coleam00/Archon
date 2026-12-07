/**
 * Everything that waits on the operator across the install's projects, as `archon workflow
 * attention` lists it. A project's Needs you tab draws its share of it with the same component
 * (`NeedsYouBody`).
 */
import type { ReactElement } from 'react';
import { useItemAsks } from '../components/ItemAsksSection';
import { NeedsYouBody, waitingStatus } from '../components/NeedsYouBody';
import * as skill from '../skills';
import { useEntity } from '../store/cache';
import { ALL_SCOPE, K } from '../store/keys';

export function NeedsYouPage(): ReactElement {
  const { data: attention, error } = useEntity<skill.RunsAttention>(
    K.runsAttention,
    skill.listRunsNeedingAttention
  );
  const itemAsks = useItemAsks(attention, ALL_SCOPE);
  return (
    <section className="flex h-full min-h-0 flex-col">
      <header className="border-b border-border px-4 py-4 md:px-6">
        <h1 className="text-base font-medium text-text-primary">Needs you</h1>
        <p role="status" className="text-xs text-text-tertiary">
          {waitingStatus(attention, error)}
        </p>
      </header>
      <div
        data-needs-you
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pb-8 pt-4 md:px-6"
      >
        <NeedsYouBody
          attention={attention}
          error={error}
          emptyTitle="Nothing needs you."
          showProject
          itemAsks={itemAsks}
        />
      </div>
    </section>
  );
}
