import { CodexProvider } from './provider';
export { descriptor } from './descriptor';
export function createProvider(
  ...args: ConstructorParameters<typeof CodexProvider>
): CodexProvider {
  return new CodexProvider(...args);
}
