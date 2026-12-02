/**
 * Skill API — the single mutation surface for the console.
 *
 * Every UI action in the console calls exactly one of these verbs.
 * Internal orchestrators (CLI, Claude Code skill, future LLM driver) call
 * the same verbs via their own transport. If a UI interaction can't be
 * expressed as a skill verb, the verb set is wrong, not the UI.
 */

export * from './projects';
export * from './workflows';
export * from './worktrees';
export * from './runs';
export * from './metrics';
export * from './forge';
export * from './startRun';
export * from './messages';
export * from './conversations';
export * from './envVars';
export * from './settings';
export {
  listProviders,
  listPiModels,
  listOpencodeCredentials,
  OPENCODE_LOAD_TIMEOUT_MS,
  type ProviderInfo,
  type PiModelInfo,
  type OpencodeCredentialProvider,
  type ProviderModelCatalog,
} from './providers';
export * from './github';
export * from './providerKeys';

export { HttpError } from '../lib/http';
