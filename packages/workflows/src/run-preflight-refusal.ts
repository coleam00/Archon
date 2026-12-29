/**
 * A start refused for the operator to fix (a credential, a model's effort, an item's landing
 * branch), not a host fault. A launch that fails with one shows its message in the followed
 * run, attention and the watch; any other launch error stays masked there. So extend this only
 * when the message is written for the operator and any text it quotes has credentials masked.
 */
export abstract class RunPreflightRefusedError extends Error {}
