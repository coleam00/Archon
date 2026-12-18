import type { ChatActor } from '@archon/chat-contract';

/**
 * Who one CLI invocation acts as: the install operator, or the chat member whose turn
 * credential it carried (`TURN_CREDENTIAL_ENV`), resolved once before any command runs.
 * Kept apart from `calling-node.ts`, which loads workflow schemas, so CLI startup can name it.
 */
export type CliCaller = { kind: 'operator' } | { kind: 'member'; actor: ChatActor };

/** The caller of every CLI invocation that carries no turn credential. */
export const OPERATOR_CALLER: CliCaller = { kind: 'operator' };
