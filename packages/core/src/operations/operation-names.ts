/**
 * How an operator operation is named. A declaration states two words, its `resource` and its
 * `action`; `declareOperations` derives every other name from them, so no declaration
 * chooses one and no two can drift:
 *
 * - the table and chat tool name, `resource + Capitalize(action)`: `runCancel`;
 * - the HTTP route, `/api/<kebab(resource)>/<kebab(action)>`: `/api/run/cancel`;
 * - the OpenAPI input and result names, `<Name>Input` and `<Name>Result`: `RunCancelInput`;
 * - the CLI command, `[resource, kebab(action)]`, unless the declaration states an
 *   established one (`workflow cancel`).
 *
 * The CLI loads this module at startup beside the declarations, so it imports nothing at
 * runtime (`check:cli-import-boundary` proves it).
 */
import type {
  CliAddress,
  OperationDeclaration,
  OperationHttp,
  OperationPermission,
} from './operation';

/** `S` in kebab case: `includeClosed` is `include-closed`. */
export type Kebab<S extends string> = S extends `${infer Head}${infer Tail}`
  ? `${Head extends Lowercase<Head> ? Head : `-${Lowercase<Head>}`}${Kebab<Tail>}`
  : S;

/**
 * `word` in kebab case: how an input key is spelled as a CLI flag, and how a resource or an
 * action is spelled in a route or a default CLI command.
 */
export function kebab<S extends string>(word: S): Kebab<S> {
  return word.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`) as Kebab<S>;
}

function capitalize<S extends string>(word: S): Capitalize<S> {
  return `${word.charAt(0).toUpperCase()}${word.slice(1)}` as Capitalize<S>;
}

/** An operation as its declaration is written: everything but the names derived from it. */
export interface DeclaredOperation {
  resource: string;
  action: string;
  permission: OperationPermission;
  answersWithSecret?: true;
  readOnly: boolean;
  cli: Omit<CliAddress, 'command'> & { command?: CliAddress['command'] };
  http: Omit<OperationHttp, 'path' | 'names'>;
}

/** The name of the operation declared as `D`: `resource + Capitalize(action)`. */
type NameOf<D extends DeclaredOperation> = `${D['resource']}${Capitalize<D['action']>}`;

/** The declaration `D` with every derived name filled in: what every surface reads. */
export type ResolvedOperation<D extends DeclaredOperation> = Omit<D, 'cli' | 'http'> & {
  name: NameOf<D>;
  cli: Omit<D['cli'], 'command'> & {
    command: D['cli'] extends { command: infer C extends CliAddress['command'] }
      ? C
      : readonly [D['resource'], Kebab<D['action']>];
  };
  http: D['http'] & {
    path: `/api/${Kebab<D['resource']>}/${Kebab<D['action']>}`;
    names: { input: `${Capitalize<NameOf<D>>}Input`; result: `${Capitalize<NameOf<D>>}Result` };
  };
};

/**
 * What a written declaration may not do. A generic `T` gets no excess-property check, so each
 * refusal is spelled out: a stated `name`, `http.path` or `http.names`; an input key that is
 * not camelCase (its flag is derived from it); and a table key that is not the entry's name.
 */
type Checks<T extends Readonly<Record<string, DeclaredOperation>>> = {
  readonly [K in keyof T]: {
    name?: never;
    http: { path?: never; names?: never };
    cli: { input: { readonly [I in keyof T[K]['cli']['input'] & `${string}-${string}`]: never } };
  } & (K extends NameOf<T[K]> ? unknown : { key: `the key must be ${NameOf<T[K]>}` });
};

/** One declaration with its derived names filled in. */
function resolve(declared: DeclaredOperation): OperationDeclaration {
  const name = `${declared.resource}${capitalize(declared.action)}`;
  return {
    ...declared,
    name,
    cli: {
      ...declared.cli,
      command: declared.cli.command ?? [declared.resource, kebab(declared.action)],
    },
    http: {
      ...declared.http,
      path: `/api/${kebab(declared.resource)}/${kebab(declared.action)}`,
      names: { input: `${capitalize(name)}Input`, result: `${capitalize(name)}Result` },
    },
  };
}

/** Declarations, each under its own name, with every derived name filled in. */
export function declareOperations<const T extends Readonly<Record<string, DeclaredOperation>>>(
  declared: T & Checks<T>
): { readonly [K in keyof T]: ResolvedOperation<T[K]> } {
  return Object.fromEntries(
    Object.entries(declared).map(([key, declaration]) => [key, resolve(declaration)])
  ) as { readonly [K in keyof T]: ResolvedOperation<T[K]> };
}

/**
 * For each family in `F`, its names an earlier family already declares, each mapped to a
 * message no declaration satisfies; with no shared name, the family itself.
 */
type Disjoint<F extends readonly object[], Seen = never> = F extends readonly [
  infer Head extends object,
  ...infer Tail extends readonly object[],
]
  ? [
      {
        [K in keyof Head]: K extends Seen
          ? `${K & string} is declared by an earlier family`
          : Head[K];
      },
      ...Disjoint<Tail, Seen | keyof Head>,
    ]
  : [];

/** The families in `F` as one record. */
type Joined<F extends readonly object[]> = F extends readonly [
  infer Head,
  ...infer Tail extends readonly object[],
]
  ? Head & Joined<Tail>
  : unknown;

/**
 * Families of declarations joined into one table, in argument order: the order the CLI help
 * and the OpenAPI document list them. A name two families declare does not compile, where a
 * plain spread would let the later one silently replace the earlier.
 */
export function joinDeclarations<
  const F extends readonly Readonly<Record<string, OperationDeclaration>>[],
>(...families: F & Disjoint<F>): { readonly [K in keyof Joined<F>]: Joined<F>[K] } {
  return Object.assign({}, ...families);
}
