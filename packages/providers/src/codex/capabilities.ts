import type { ProviderCapabilities } from '../types';

export const CODEX_CAPABILITIES: ProviderCapabilities = {
  backgroundWork: 'reported',
  sessionResume: true,
  sessionFork: true, // `thread/fork` copies a thread into a new one
  forkLosesPromptCache: true, // measured on 0.180.0: a forked thread reads at most the system prompt from it
  turnMessages: true, // `turn/steer` adds input to the active turn
  mcp: true,
  hooks: false,
  // Codex has native filesystem skills, but does not implement Archon's per-node
  // `skills:` list. Workflow nodes suppress the automatic catalog and authors
  // invoke installed skills explicitly with `$skill-name` in the node body.
  skills: false,
  plugins: true, // a workflow node's thread loads only the plugins it names (./scope.ts)
  agents: false,
  toolRestrictions: false,
  structuredOutput: 'enforced', // turn outputSchema grammar-constrains decoding
  structuredOutputCorrection: 'same-session', // thread/resume keeps the node's work; outputSchema rides every turn
  requiresAllPropertiesRequired: true, // OpenAI strict-mode: every key in properties must appear in required
  envInjection: true,
  costControl: false,
  // The three `false` reporting flags below were checked against the 0.180.0 protocol.
  // Usage carries tokens only. The one amount per response (`usageMetadata.amount` on the
  // internal-only `rawResponse/completed`) names no currency.
  costReporting: false,
  tokenReporting: true,
  // A turn ends only completed, interrupted or failed. A reply cut off at the output limit
  // is a failed turn.
  stopReasonReporting: false,
  turnCountReporting: false, // the protocol has no number of turns
  resolvedModelReporting: true,
  // Codex reads the node-level `effort:` field like every other effort-capable
  // provider and translates it to the turn's reasoning `effort` internally
  // (#2556). Before that it was `false` — which was read as "Codex cannot do
  // reasoning depth" rather than the truth, "Codex spells it differently".
  effortControl: true,
  fallbackModel: false,
  sandbox: false,
  settingSources: false, // Claude Agent SDK-only knob (which setting sources the agent loads)
  nativeTools: true,
  containerExec: false, // no in-container spawn path yet (fail-fast source of truth)
};
