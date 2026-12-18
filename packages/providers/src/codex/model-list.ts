/**
 * Codex model listing: the `model/list` pages an initialized app-server answers, and the
 * provider catalog built from them.
 */
import { z } from 'zod';
import type { ProviderModelCatalog } from '@archon/provider-contract';
import type { AppServerConnection } from './app-server';
import type { CodexLogin } from './login';
import { accountResponseSchema } from './native-account-status';
import type { Model } from './protocol/v2/Model';
import type { ModelListResponse } from './protocol/v2/ModelListResponse';
import type { ReasoningEffortOption } from './protocol/v2/ReasoningEffortOption';

/**
 * The `model/list` fields a listing reads. A model's other fields are left unvalidated,
 * so a Codex that adds one still lists.
 */
const modelListPageSchema = z.object({
  data: z.array(
    z.object({
      model: z.string().min(1),
      displayName: z.string(),
      supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string().min(1) })),
    })
  ),
  nextCursor: z.string().nullable(),
}) satisfies z.ZodType<{
  data: (Pick<Model, 'model' | 'displayName'> & {
    supportedReasoningEfforts: Record<
      keyof Pick<ReasoningEffortOption, 'reasoningEffort'>,
      string
    >[];
  })[];
  nextCursor: ModelListResponse['nextCursor'];
}>;
type ListedModel = z.infer<typeof modelListPageSchema>['data'][number];

/**
 * Every model `connection` lists, following `nextCursor`. Without an Archon-supplied
 * `login` it first reads the user's own Codex login; `undefined` means there is none.
 */
export async function readCodexModels(
  connection: AppServerConnection,
  login: CodexLogin | undefined,
  aborted: Promise<never>
): Promise<ListedModel[] | undefined> {
  if (!login) {
    const account = accountResponseSchema.parse(
      await Promise.race([aborted, connection.request('account/read', { refreshToken: false })])
    );
    // A provider that needs no OpenAI login authenticates on its own terms.
    if (account.account === null && account.requiresOpenaiAuth) return undefined;
  }
  const listed: ListedModel[] = [];
  let cursor: string | null = null;
  do {
    const page = modelListPageSchema.parse(
      await Promise.race([
        aborted,
        connection.request('model/list', { cursor, includeHidden: false }),
      ])
    );
    listed.push(...page.data);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return listed;
}

/** The catalog of `models`, each with its reasoning efforts when Codex reports any. */
export function codexModelCatalog(
  models: readonly ListedModel[] | undefined
): ProviderModelCatalog {
  if (!models) return { state: 'not_connected' };
  return {
    state: 'models',
    models: models.map(({ model, displayName, supportedReasoningEfforts: efforts }) => ({
      id: model,
      label: displayName,
      ...(efforts.length ? { reasoningLevels: efforts.map(o => o.reasoningEffort) } : {}),
    })),
  };
}
