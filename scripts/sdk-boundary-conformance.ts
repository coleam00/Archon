/**
 * SDK-free copies of provider SDK types, compared with the installed SDK on every type-check.
 *
 * Each `boundary` entry in `sdk-type-exceptions.ts` has one comparison here, and
 * `check-sdk-type-drift.ts` refuses an entry whose comparison is missing or compares
 * anything other than the named local declaration and SDK export. A failing comparison
 * names the field: `Type '"maxTurns"' does not satisfy the constraint 'never'`.
 *
 * This file only declares types. It lives in the root scripts project because that project
 * can import every package's source, and it resolves the SDKs through the paths in
 * `scripts/tsconfig.json`.
 */
import type {
  AgentDefinition as SdkAgentDefinition,
  EffortLevel as SdkEffortLevel,
  SandboxSettings as SdkSandboxSettings,
} from '@anthropic-ai/claude-agent-sdk';
import type {
  OAuthAuthInfo as SdkOAuthAuthInfo,
  OAuthCredentials as SdkOAuthCredentials,
  OAuthDeviceCodeInfo as SdkOAuthDeviceCodeInfo,
  OAuthLoginCallbacks as SdkOAuthLoginCallbacks,
} from '@earendil-works/pi-ai/oauth';
import type { OAuthCredentials } from '../packages/core/src/credentials/delivery';
import type {
  OAuthAuthInfo,
  OAuthDeviceCodeInfo,
  OAuthLoginCallbacks,
  SubscriptionOAuthCredentials,
} from '../packages/core/src/credentials/subscription-oauth';
import type { AgentDefinition } from '../packages/provider-contract/src/agent-provider';
import type { AssertNever } from '../packages/provider-contract/src/effort';
import type { EffortLevel } from '../packages/workflows/src/schemas/effort';
import type { SandboxSettings } from '../packages/workflows/src/schemas/provider-options';

type KnownFields<T> = {
  [K in keyof T as string extends K ? never : number extends K ? never : K]: T[K];
};

type SameValue<L, S> = [L] extends [S]
  ? [S] extends [L]
    ? never
    : 'different value'
  : 'different value';

/**
 * The fields where a local boundary type `L` disagrees with the SDK type `S`, as dotted paths,
 * or never. Fields only the SDK declares are allowed: a boundary exposes a supported subset.
 * Every field `L` declares must exist in `S` with the same optionality, nullability and type.
 * Arrays, and dictionaries with no declared fields, must match exactly. An object with declared
 * fields and an index signature (a passthrough schema) is compared field by field.
 */
export type FieldDrift<L, S> =
  | SameValue<Extract<L, null | undefined>, Extract<S, null | undefined>>
  | ValueDrift<NonNullable<L>, NonNullable<S>>;

type ValueDrift<L, S> = [L] extends [readonly unknown[]]
  ? SameValue<L, S>
  : [L] extends [object]
    ? [keyof KnownFields<L>] extends [never]
      ? SameValue<L, S>
      : [S] extends [object]
        ?
            | Exclude<keyof KnownFields<L>, keyof KnownFields<S>>
            | {
                [K in keyof KnownFields<L> & keyof KnownFields<S>]: FieldPath<
                  K,
                  FieldDrift<L[K], S[K]>
                >;
              }[keyof KnownFields<L> & keyof KnownFields<S>]
        : 'different value'
    : SameValue<L, S>;

type FieldPath<K, Drift> = Drift extends 'different value'
  ? K & string
  : Drift extends string
    ? `${K & string}.${Drift}`
    : never;

export type AgentDefinitionConformance = AssertNever<
  FieldDrift<AgentDefinition, SdkAgentDefinition>
>;
export type SandboxSettingsConformance = AssertNever<
  FieldDrift<SandboxSettings, SdkSandboxSettings>
>;
export type EffortLevelConformance = AssertNever<Exclude<SdkEffortLevel, EffortLevel>>;
export type OAuthCredentialsConformance = AssertNever<
  Exclude<SdkOAuthCredentials, OAuthCredentials>
>;
export type OAuthAuthInfoConformance = AssertNever<FieldDrift<OAuthAuthInfo, SdkOAuthAuthInfo>>;
export type OAuthDeviceCodeInfoConformance = AssertNever<
  FieldDrift<OAuthDeviceCodeInfo, SdkOAuthDeviceCodeInfo>
>;
export type OAuthLoginCallbacksConformance = AssertNever<
  Exclude<OAuthLoginCallbacks, SdkOAuthLoginCallbacks>
>;

// Core's subscription credentials must stay assignable to Pi's. Core cannot import the Pi SDK
// and providers cannot import core, so this is where they meet.
export type SubscriptionTokenConformance = AssertNever<
  SubscriptionOAuthCredentials extends SdkOAuthCredentials
    ? never
    : 'incompatible subscription tokens'
>;

// FieldDrift's own cases. Each probe must fail to compile; a probe that compiles fails the
// type-check through its unused @ts-expect-error.
type Probe = { network?: { allowedDomains?: string[] }; tags?: Record<string, string[]> };
type NestedType = { network?: { allowedDomains?: number[] } };
type Required = { network: NonNullable<Probe['network']> };
type Nullable = { network?: Probe['network'] | null };
type ExtraField = { other?: string };
type Dictionary = { tags?: Record<string, number[]> };
// @ts-expect-error a changed nested field type
export type NestedTypeProbe = AssertNever<FieldDrift<NestedType, Probe>>;
// @ts-expect-error a field the SDK has as optional, made required
export type RequiredProbe = AssertNever<FieldDrift<Required, Probe>>;
// @ts-expect-error null added to a field
export type NullProbe = AssertNever<FieldDrift<Nullable, Probe>>;
// @ts-expect-error a field the SDK does not have
export type ExtraFieldProbe = AssertNever<FieldDrift<ExtraField, Probe>>;
// @ts-expect-error a dictionary value type changed
export type DictionaryProbe = AssertNever<FieldDrift<Dictionary, Probe>>;
export type SubsetProbe = AssertNever<FieldDrift<{ tags?: Probe['tags'] }, Probe>>;
