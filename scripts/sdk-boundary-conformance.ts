/**
 * How Archon's SDK-free copies of provider SDK types are compared with the installed SDK on
 * every type-check. The comparison for each `boundary` entry in `sdk-type-exceptions.ts` is
 * rendered from the ledger into `sdk-boundary-conformance.generated.ts`; this file holds the
 * helper those comparisons use, its own cases, and the field-aware checks for OAuth shapes the
 * ledger compares directionally. A failing comparison names the field, for example
 * `Type '"maxTurns"' does not satisfy the constraint 'never'`.
 *
 * Both files only declare types. They live in the root scripts project because it can import
 * every package's source; it resolves the SDKs through the paths in `scripts/tsconfig.json`.
 */
import type { OAuthCredentials as SdkOAuthCredentials } from '@earendil-works/pi-ai/oauth';
import type { SubscriptionOAuthCredentials } from '../packages/core/src/credentials/subscription-oauth';
import type { AssertNever } from '../packages/provider-contract/src/effort';

export type KnownFields<T> = {
  [K in keyof T as string extends K ? never : number extends K ? never : K]: T[K];
};

type OptionalKeys<T> = {
  [K in keyof KnownFields<T>]-?: Partial<Pick<KnownFields<T>, K>> extends Pick<KnownFields<T>, K>
    ? K
    : never;
}[keyof KnownFields<T>];

type SameValue<L, S> = [L] extends [S]
  ? [S] extends [L]
    ? never
    : 'different value'
  : 'different value';

/**
 * The fields where a local boundary type `L` disagrees with the SDK type `S`, as dotted paths,
 * or never. Fields only the SDK declares are allowed: a boundary exposes a supported subset.
 * Every field `L` declares must exist in `S` with the same optionality (whether the key may be
 * left out, not only whether its type includes undefined), nullability and type. Arrays, and
 * dictionaries with no declared fields, must match exactly. An object with declared fields and
 * an index signature (a passthrough schema) is compared field by field and must also stay
 * compatible as a whole, reported as `[string]`.
 */
export type FieldDrift<L, S> =
  | SameValue<Extract<L, null | undefined>, Extract<S, null | undefined>>
  | ValueDrift<NonNullable<L>, NonNullable<S>>;

type ValueDrift<L, S> = [L] extends [readonly unknown[]]
  ? SameValue<L, S>
  : [L] extends [(...args: never[]) => unknown]
    ? FunctionDrift<L, S>
    : [L] extends [object]
      ? [keyof KnownFields<L>] extends [never]
        ? SameValue<L, S>
        : [S] extends [object]
          ? ObjectDrift<L, S>
          : 'different value'
      : SameValue<L, S>;

// Method parameters are bivariant under assignability, so a widened parameter would pass a
// whole-function comparison. Parameters and return type are compared exactly instead.
type FunctionDrift<L, S> = L extends (...args: infer LArgs) => infer LReturn
  ? S extends (...args: infer SArgs) => infer SReturn
    ?
        | FieldPath<'(parameters)', SameValue<LArgs, SArgs>>
        | FieldPath<'(return)', SameValue<LReturn, SReturn>>
    : 'different value'
  : 'different value';

type Shared<L, S> = keyof KnownFields<L> & keyof KnownFields<S>;

/**
 * FieldDrift over only the fields both sides declare by name. For a type whose index signature
 * would otherwise make an SDK-only key look like a local field, such as core's subscription
 * credentials, which inherit `Record<string, unknown>`.
 */
export type SharedFieldDrift<L, S> = FieldDrift<Pick<L, Shared<L, S>>, Pick<S, Shared<L, S>>>;

type ObjectDrift<L, S> =
  KeyDrift<L, S> extends infer Drift
    ? Drift | ([Drift] extends [never] ? IndexDrift<L, S> : never)
    : never;

type KeyDrift<L, S> =
  | Exclude<keyof KnownFields<L>, keyof KnownFields<S>>
  | (Shared<L, S> &
      (Exclude<OptionalKeys<L>, OptionalKeys<S>> | Exclude<OptionalKeys<S>, OptionalKeys<L>>))
  | { [K in Shared<L, S>]: FieldPath<K, FieldDrift<L[K], S[K]>> }[Shared<L, S>];

// A passthrough object must also stay compatible as a whole with the SDK's, so narrowing its
// index signature (a catchall that constrains SDK-only keys) is caught. It is reported only
// when no field drifted, so a field's own name is not buried under it.
type IndexDrift<L, S> = string extends keyof L ? FieldPath<'[string]', SameValue<L, S>> : never;

type FieldPath<K, Drift> = Drift extends 'different value'
  ? K & string
  : Drift extends string
    ? `${K & string}.${Drift}`
    : never;

// Core's subscription credentials must stay assignable to Pi's, and the token fields both
// declare must match exactly, by name; token fields only Pi declares stay allowed. Core cannot import the Pi SDK and providers cannot
// import core, so this is where they meet.
export type SubscriptionTokenConformance = AssertNever<
  SubscriptionOAuthCredentials extends SdkOAuthCredentials
    ? never
    : 'incompatible subscription tokens'
>;
export type SubscriptionTokenFields = AssertNever<
  SharedFieldDrift<SubscriptionOAuthCredentials, SdkOAuthCredentials>
>;

// FieldDrift's own cases. Each probe must fail to compile; a probe that compiles fails the
// type-check through its unused @ts-expect-error. The field probes have no index signature,
// so each one isolates the check it names.
type Probe = { network?: { allowedDomains?: string[] }; tags?: Record<string, string[]> };
type NestedType = { network?: { allowedDomains?: number[] } };
type Required = { network: NonNullable<Probe['network']> };
type RequiredUndefined = { network: Probe['network'] };
type Nullable = { network?: Probe['network'] | null };
type ExtraField = { other?: string };
type Dictionary = { tags?: Record<string, number[]> };
type Passthrough = { label?: string; [key: string]: unknown };
type Callbacks = { onProgress?(message: string): void };
type WidenedParameter = { onProgress?(message: string | number): void };
type Token = { access: string; [key: string]: unknown };
type TokenWithMetadata = { access: string; tokenType?: string; [key: string]: unknown };
type NarrowedIndex = { label?: string; [key: string]: string | undefined };
// @ts-expect-error a changed nested field type
export type NestedTypeProbe = AssertNever<FieldDrift<NestedType, Probe>>;
// @ts-expect-error a field the SDK has as optional, made required
export type RequiredProbe = AssertNever<FieldDrift<Required, Probe>>;
// @ts-expect-error a field made required while its type still allows undefined
export type RequiredUndefinedProbe = AssertNever<FieldDrift<RequiredUndefined, Probe>>;
// @ts-expect-error null added to a field
export type NullProbe = AssertNever<FieldDrift<Nullable, Probe>>;
// @ts-expect-error a field the SDK does not have
export type ExtraFieldProbe = AssertNever<FieldDrift<ExtraField, Probe>>;
// @ts-expect-error a dictionary value type changed
export type DictionaryProbe = AssertNever<FieldDrift<Dictionary, Probe>>;
// @ts-expect-error a passthrough index signature narrowed
export type NarrowedIndexProbe = AssertNever<FieldDrift<NarrowedIndex, Passthrough>>;
export type SubsetProbe = AssertNever<FieldDrift<{ tags?: Probe['tags'] }, Probe>>;
export type PassthroughProbe = AssertNever<FieldDrift<Passthrough, Passthrough>>;
// @ts-expect-error a method parameter widened, which method assignability would accept
export type WidenedParameterProbe = AssertNever<FieldDrift<WidenedParameter, Callbacks>>;
export type SdkOnlyTokenFieldProbe = AssertNever<SharedFieldDrift<Token, TokenWithMetadata>>;
