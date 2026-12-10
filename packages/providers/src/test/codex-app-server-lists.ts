/** The paged list answers of the fake Codex app-server (`codex-app-server-fake.ts`). */
import type { McpServerStatus } from '../codex/protocol/v2/McpServerStatus';
import type { Model } from '../codex/protocol/v2/Model';

/** The `mcpServerStatus/list` fields a test sets; the rest are filled in. */
export type ServerStatus = Pick<McpServerStatus, 'name' | 'pluginId' | 'runtimeStatus'> &
  Partial<Pick<McpServerStatus, 'toolsError'>>;

/** The page a paged list request's `cursor` names; one empty page when none are scripted. */
export function pageOf<T, R>(
  pages: readonly T[][] = [[]],
  params: unknown,
  item: (value: T) => R
): { data: R[]; nextCursor: string | null } {
  const { cursor } = params as { cursor?: string | null };
  const index = cursor ? Number(cursor) : 0;
  const nextCursor = index + 1 < pages.length ? String(index + 1) : null;
  return { data: (pages[index] ?? []).map(item), nextCursor };
}

export function mcpServerStatus(server: ServerStatus): McpServerStatus {
  return {
    ...server,
    httpOrigin: null,
    serverInfo: null,
    serverCapabilities: null,
    tools: {},
    toolListMeta: null,
    toolsError: server.toolsError ?? null,
    resources: [],
    resourceTemplates: [],
    authStatus: 'unsupported',
  };
}

/** The `model/list` fields a test sets; the rest are filled in. */
export type FakeModel = Pick<Model, 'model' | 'displayName'> & { efforts?: string[] };

export function fakeModel({ efforts = [], ...model }: FakeModel): Model {
  return {
    ...model,
    id: model.model,
    upgrade: null,
    upgradeInfo: null,
    availabilityNux: null,
    description: '',
    modelSpecialty: null,
    hidden: false,
    supportedReasoningEfforts: efforts.map(reasoningEffort => ({
      reasoningEffort,
      description: '',
    })),
    defaultReasoningEffort: efforts[0] ?? 'medium',
    inputModalities: [],
    supportsPersonality: false,
    multiAgentVersion: null,
    additionalSpeedTiers: [],
    serviceTiers: [],
    defaultServiceTier: null,
    availableAccessPrograms: null,
    isDefault: false,
  };
}
