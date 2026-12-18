/**
 * The env var a chat turn hands its assistant's shell: the turn's credential, which the
 * `archon` CLI resolves to the chatting user and acts as. The chat turn sets it
 * (`@archon/core` orchestrator) and the CLI reads it, so both take the name from here.
 */
export const TURN_CREDENTIAL_ENV = 'ARCHON_TURN_CREDENTIAL';
