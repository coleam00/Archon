export { buildSDKHooksFromYAML } from './node-config';
import { ClaudeProvider } from './provider';
export { descriptor } from './descriptor';
export function createProvider(
  ...args: ConstructorParameters<typeof ClaudeProvider>
): ClaudeProvider {
  return new ClaudeProvider(...args);
}
