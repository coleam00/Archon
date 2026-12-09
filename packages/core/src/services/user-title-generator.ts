import { createLogger } from '@archon/paths';
import { consumesStoredCredential, withUserCredentials } from '@archon/provider-contract';
import { getRegistration, isRegisteredProvider } from '@archon/providers';
import { deliverUserCredentials } from '../credentials/delivery';
import {
  resolveUserProviderCredentials,
  type UserProviderCredential,
} from '../credentials/user-provider-resolution';
import { providerRotationSaver } from '../db/user-provider-key-store';
import { isPerUserGitHubEnabled } from '../github-auth/config';
import type { TitleRequest } from '../orchestrator/chat-request';
import { generateAndSetTitle } from './title-generator';

type UsableCredential = Extract<
  UserProviderCredential['stored'],
  { state: 'usable' }
>['credential'];

/** Which credentials the title request runs on, or why it is skipped. */
type TitleCredential =
  | { kind: 'skip'; reason: string }
  | { kind: 'ambient' }
  | {
      kind: 'user';
      userId: string;
      record: UserProviderCredential;
      credential: UsableCredential;
    };

const AMBIENT: TitleCredential = { kind: 'ambient' };

function skipTitle(reason: string): TitleCredential {
  return { kind: 'skip', reason };
}

async function resolveTitleCredential(
  provider: string,
  model: string | undefined,
  strict: boolean,
  userId: string | undefined,
  credentials: readonly UserProviderCredential[] | undefined
): Promise<TitleCredential> {
  if (!strict && credentials === undefined) return AMBIENT;
  // Outside strict mode a credential the user has not supplied falls back to the ambient one.
  const unavailable = (reason: string): TitleCredential => (strict ? skipTitle(reason) : AMBIENT);
  // A user's credential belongs to an identity; without one there is none to use.
  if (!userId) return strict ? skipTitle('missing_identity') : AMBIENT;
  if (!isRegisteredProvider(provider)) return unavailable('unknown_provider');
  const spec = getRegistration(provider).credentials;
  const vendor = spec.vendorFor(model);
  if (vendor === undefined) return unavailable('unresolved_vendor');
  const records = credentials ?? (await resolveUserProviderCredentials(userId, vendor));
  const record = records.find(entry => entry.vendor === vendor);
  if (!record || record.stored.state === 'not_connected') return unavailable('not_connected');
  if (record.stored.state !== 'usable') return skipTitle(record.stored.state);
  const credential = record.stored.credential;
  if (!consumesStoredCredential(spec, vendor, credential.kind)) {
    return skipTitle('incompatible_credential');
  }
  return { kind: 'user', userId, record, credential };
}

export async function generateTitleForUser(
  conversationDbId: string,
  userMessage: string,
  request: TitleRequest,
  cwd: string,
  userId?: string,
  workflowName?: string,
  credentials?: readonly UserProviderCredential[]
): Promise<void> {
  const log = createLogger('service.user-title-generator');
  const skip = (reason: string): void => {
    log.warn({ conversationDbId, provider: request.provider, reason }, 'title.credential_skipped');
  };
  try {
    const strict = isPerUserGitHubEnabled();
    let options = {
      ...request.options,
      model: process.env.TITLE_GENERATION_MODEL || request.options.model,
    };
    const resolved = await resolveTitleCredential(
      request.provider,
      options.model,
      strict,
      userId,
      credentials
    );
    if (resolved.kind === 'skip') return skip(resolved.reason);
    if (resolved.kind === 'user') {
      const delivered = [{ provider: resolved.record.provider, cred: resolved.credential }];
      const delivery = deliverUserCredentials(
        delivered,
        [request.provider],
        providerRotationSaver(resolved.userId, delivered)
      );
      options = withUserCredentials(options, delivery.providers[request.provider]);
    }
    await generateAndSetTitle(
      conversationDbId,
      userMessage,
      request.provider,
      cwd,
      workflowName,
      options.assistantConfig,
      options
    );
  } catch {
    // Credential errors can contain vendor responses; never log them with message text or secrets.
    skip('preparation_failed');
  }
}
