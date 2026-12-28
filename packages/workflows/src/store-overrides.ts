import type { IWorkflowStore } from './store';

/**
 * `store` with `overrides` in place of those methods. Every other member is read from the
 * store itself and every other method runs with the store as `this`, so a store whose methods
 * live on its prototype, or keep state on the instance, behaves as it did unwrapped.
 */
export function overriding(
  store: IWorkflowStore,
  overrides: Partial<IWorkflowStore>
): IWorkflowStore {
  return new Proxy(store, {
    get(target, property) {
      if (Object.hasOwn(overrides, property)) return Reflect.get(overrides, property);
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
