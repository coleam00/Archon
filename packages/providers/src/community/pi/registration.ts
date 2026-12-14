import { descriptorRegistration } from '../../descriptor-registration';
import { isRegisteredProvider, registerProvider } from '../../registry';
import { descriptor } from './descriptor';
import { createProvider } from './index';

export function registerPiProvider(): void {
  if (isRegisteredProvider(descriptor.id)) return;
  registerProvider(descriptorRegistration(descriptor, () => createProvider()));
}
