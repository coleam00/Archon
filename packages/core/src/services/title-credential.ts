import { createLogger } from '@archon/paths';
import { consumesStoredCredential, withUserCredentials } from '@archon/provider-contract';
import { getRegistration, isRegisteredProvider } from '@archon/providers';
import { deliverUserCredentials } from '../credentials/delivery';
import { projectKeyOfCodebase, selectCredential } from '../credentials/selection';
import { readCredential, storedCredentialReader } from '../db/named-credentials';
import type { TitleRequest } from '../orchestrator/chat-request';
import { generateAndSetTitle } from './title-generator';

type TitleOptions = TitleRequest['options'];

/**
 * The request options a title call runs on, or why it is skipped. The credential is the one
 * the conversation's project (else the install) chose for the title vendor
 * (`selectCredential`), as for a chat turn: a native selection, or a credential the provider
 * does not consume, runs on the host's login; a refusal or an unusable credential skips the
 * title rather than spend another account.
 */
async function titleOptions(
  provider: string,
  options: TitleOptions,
  codebaseId: string | null | undefined
): Promise<{ options: TitleOptions } | { skip: string }> {
  // An unknown provider or a model with no static vendor consumes no stored credential.
  if (!isRegisteredProvider(provider)) return { options };
  const spec = getRegistration(provider).credentials;
  const vendor = spec.vendorFor(options.model);
  if (vendor === undefined) return { options };
  const selection = await selectCredential(vendor, await projectKeyOfCodebase(codebaseId));
  if (selection.state === 'refused') return { skip: 'refused' };
  if (selection.state === 'native') return { options };
  if (!consumesStoredCredential(spec, vendor, selection.kind)) return { options };
  const stored = await readCredential(selection.id);
  if (stored.state !== 'usable') return { skip: stored.state };
  const delivered = [
    { id: selection.id, name: selection.name, provider: vendor, cred: stored.credential },
  ];
  const delivery = deliverUserCredentials(delivered, [provider], storedCredentialReader(delivered));
  return { options: withUserCredentials(options, delivery.providers[provider]) };
}

/**
 * Generate and store a conversation's title, on the credential its project (`codebaseId`;
 * none: the install) chose. Never throws: a title is a convenience, so a failure is logged
 * without message text or secrets, and the conversation keeps its placeholder.
 */
export async function generateTitle(
  conversationDbId: string,
  userMessage: string,
  request: TitleRequest,
  cwd: string,
  codebaseId?: string | null,
  workflowName?: string
): Promise<void> {
  const log = createLogger('service.title-credential');
  const skip = (reason: string): void => {
    log.warn({ conversationDbId, provider: request.provider, reason }, 'title.credential_skipped');
  };
  try {
    const resolved = await titleOptions(
      request.provider,
      { ...request.options, model: process.env.TITLE_GENERATION_MODEL || request.options.model },
      codebaseId
    );
    if ('skip' in resolved) return skip(resolved.skip);
    await generateAndSetTitle(
      conversationDbId,
      userMessage,
      request.provider,
      cwd,
      workflowName,
      resolved.options
    );
  } catch {
    // Credential errors can contain vendor responses; never log them with message text or secrets.
    skip('preparation_failed');
  }
}
