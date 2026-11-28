/**
 * Derived-attention and attention-wait-start DB mocks for `api-workflow-runs-harness.ts`.
 */
import { mock } from 'bun:test';
import type { AttentionOutcomeEvents } from '@archon/workflows/attention-overturn-stats';
import {
  EMPTY_DERIVED_ATTENTION_FACTS,
  type DerivedAttentionFacts,
} from '@archon/workflows/derived-attention-items';
import type { IWorkflowStore } from '@archon/workflows/store';

export const mockListDerivedAttentionFacts = mock(
  async (): Promise<DerivedAttentionFacts> => EMPTY_DERIVED_ATTENTION_FACTS
);
mock.module('@archon/core/db/derived-attention', () => ({
  listDerivedAttentionFacts: mockListDerivedAttentionFacts,
}));

export const mockListAttentionWaitStarts = mock<IWorkflowStore['listAttentionWaitStarts']>(
  async () => []
);
export const mockListWorkflowNoticeRows = mock<IWorkflowStore['listWorkflowNoticeRows']>(
  async () => []
);
export const mockListAttentionOutcomeEvents = mock(
  async (): Promise<AttentionOutcomeEvents> => ({
    waitAnswered: [],
    askAnswered: [],
    overturned: [],
  })
);
mock.module('@archon/core/db/attention-wait-starts', () => ({
  listAttentionWaitStarts: mockListAttentionWaitStarts,
  listWorkflowNoticeRows: mockListWorkflowNoticeRows,
  listAttentionOutcomeEvents: mockListAttentionOutcomeEvents,
}));
