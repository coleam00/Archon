export { PiProvider } from './provider';
import { PiProvider } from './provider';
export { descriptor } from './descriptor';
export function createProvider(...args: ConstructorParameters<typeof PiProvider>): PiProvider {
  return new PiProvider(...args);
}
