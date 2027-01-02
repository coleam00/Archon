/**
 * An operation's `input_invalid` refusal in the words of this command: the operation sees only
 * the input's keys and values, not the flag spellings and files they came from.
 */
import { resolve } from 'node:path';
import type { AnyOperation, CliInputFlag, Refusal } from '@archon/core/operations/operation';
import { inputFlagName } from '../args';

/**
 * An `input_invalid` refusal with the input keys named whose flag spelling `raw` holds as a
 * top-level key (`"inside-home"` for `insideHome`). Flags fill their keys by name, so only
 * `--data-file` JSON can hold one; it stays refused, never read as an alias.
 */
function namingMeantKeys<R extends Refusal>(
  refusal: R,
  input: Readonly<Record<string, CliInputFlag | undefined>>,
  raw: unknown
): R {
  if (refusal.code !== 'input_invalid' || typeof raw !== 'object' || raw === null) return refusal;
  const given = Object.keys(raw);
  const meant = Object.entries(input).flatMap(([key, input]) => {
    if (input === undefined) return [];
    const flag = inputFlagName(key, input);
    return flag !== key && given.includes(flag) ? [`"${key}", not "${flag}"`] : [];
  });
  if (meant.length === 0) return refusal;
  const hint = `the JSON keys are the input names, not their flag spellings: ${meant.join(', ')}`;
  return { ...refusal, message: `${refusal.message}; ${hint}` };
}

/**
 * An `input_invalid` refusal with the file named that a document flag read, when the schema
 * refuses that input.
 */
function namingReadFiles<R extends Refusal>(
  refusal: R,
  operation: AnyOperation,
  raw: unknown,
  flags: Readonly<Record<string, unknown>>,
  cwd: string
): R {
  if (refusal.code !== 'input_invalid') return refusal;
  const issues = operation.input.safeParse(raw).error?.issues ?? [];
  const read = Object.entries(operation.cli.input).flatMap(([key, input]) => {
    if (input?.kind !== 'document' || !issues.some(issue => issue.path[0] === key)) return [];
    const flag = inputFlagName(key, input);
    const path = flags[flag];
    return typeof path !== 'string' ? [] : [`--${flag} read '${resolve(cwd, path)}'`];
  });
  if (read.length === 0) return refusal;
  return { ...refusal, message: `${refusal.message} (${read.join(', ')})` };
}

/** `refusal` of the input `raw`, which `flags` gave, their relative paths read from `cwd`. */
export function refusalInFlagWords<R extends Refusal>(
  refusal: R,
  operation: AnyOperation,
  raw: unknown,
  flags: Readonly<Record<string, unknown>>,
  cwd: string
): R {
  const meant = namingMeantKeys(refusal, operation.cli.input, raw);
  return namingReadFiles(meant, operation, raw, flags, cwd);
}
