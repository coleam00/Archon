/**
 * A start refused for the operator to fix (a credential, a model's effort, an item's landing
 * branch), not a host fault. A launch that fails with one shows its message in attention and the
 * watch, which are sent to other places; of any other launch error they say only that the launch
 * failed. So extend this only when the message is written for the operator and any text it quotes
 * has credentials masked.
 */
export abstract class RunPreflightRefusedError extends Error {}
