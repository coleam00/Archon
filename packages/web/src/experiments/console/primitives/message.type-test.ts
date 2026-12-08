import type { components } from '@/lib/api.generated';
import type { MessageRole } from './message';

type AssertTrue<Value extends true> = Value;
type AssertFalse<Value extends false> = Value;
type GeneratedRole = components['schemas']['Message']['role'];

// The console role is the generated role, in both directions.
export type RoleFromApi = AssertTrue<GeneratedRole extends MessageRole ? true : false>;
export type RoleToApi = AssertTrue<MessageRole extends GeneratedRole ? true : false>;
// The API sends no system role; system rows come from the message category.
export type NoSystemRole = AssertFalse<'system' extends MessageRole ? true : false>;
