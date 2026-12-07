import { createProvider as createClaudeProvider, descriptor as claudeDescriptor } from './claude';
import { createProvider as createCodexProvider, descriptor as codexDescriptor } from './codex';
import { registerPiProvider } from './community/pi/registration';
import { descriptorRegistration } from './descriptor-registration';
import { registerProvider, isRegisteredProvider } from './registry';
/**
 * Register Claude and Codex as in-process SDK providers. Idempotent: skips registered IDs.
 * Tests and repository scripts use this; the host registers providers as processes
 * (`registerHostProviders` in core). Both build the registration from the same descriptor,
 * so config is parsed the same way.
 */
export function registerBuiltinProviders(): void {
  for (const registration of [
    descriptorRegistration(claudeDescriptor, () => createClaudeProvider()),
    descriptorRegistration(codexDescriptor, () => createCodexProvider()),
  ]) {
    if (!isRegisteredProvider(registration.id)) registerProvider(registration);
  }
}

/** Register the remaining bundled providers; new community providers install as plugins. */
export function registerCommunityProviders(): void {
  registerPiProvider();
}

export function registerInProcessProviders(): void {
  registerBuiltinProviders();
  registerCommunityProviders();
}
export { registerPiProvider } from './community/pi/registration';
export { claimPiExtensionProcessError, listPiModels } from './community/pi';
export { registerProvider } from './registry';
export { ClaudeProvider } from './claude/provider';
export { CodexProvider } from './codex/provider';
export { PiProvider } from './community/pi/provider';
