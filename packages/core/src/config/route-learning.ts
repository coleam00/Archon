/** Local missed-route evidence is independent of anonymous telemetry consent. */
export function routeLearningEnabled(): boolean {
  return process.env.ARCHON_ROUTE_LEARNING_DISABLED !== '1';
}
