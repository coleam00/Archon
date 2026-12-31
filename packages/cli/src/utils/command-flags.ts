/**
 * How the CLI reads a flag's text, for the operator table's commands and the others alike.
 * Routes load this module, so it imports no command and no core module at runtime.
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { CliFilesFlag, CliInputFlag } from '@archon/core/operations/operation';

type Values = Record<string, unknown>;

/** Reads a schedule's `--interval`, falling back to the command's default. */
export function parseIntervalSeconds(values: Values, fallback: number): number {
  const interval = values.interval === undefined ? fallback : Number(values.interval);
  if (!Number.isSafeInteger(interval) || interval <= 0)
    throw new Error('--interval must be a positive integer in seconds');
  return interval;
}

/** A flag whose text does not read. The CLI prints the message and exits 1. */
export class UsageError extends Error {}

/**
 * A flag's text, an optional sign and decimal digits, as a whole number. Any other text
 * (`0x10`, `1e1`, ` 5`) is a usage error naming the flag and its unit (`spec`); whether the
 * number is in range is the caller's to say.
 */
export function wholeNumber(spec: string, text: string): number {
  const number = Number(text);
  if (!/^[+-]?\d+$/.test(text) || !Number.isSafeInteger(number))
    throw new UsageError(`${spec} takes a whole number, not '${text}'.`);
  return number;
}

/**
 * A `pairs` flag's values as the map it fills: each `key=value` split at its first `=`. A
 * value without `=`, or a key given twice, is a usage error; whether a key or value is valid
 * is the caller's to say.
 */
export function pairsOf(
  { flag, value: form }: Pick<CliFilesFlag, 'flag' | 'value'>,
  values: unknown
): Record<string, string> {
  // A Map, so a `__proto__` key stays a key for the caller to refuse.
  const pairs = new Map<string, string>();
  for (const [index, value] of (Array.isArray(values) ? values : [values]).entries()) {
    const pair = String(value);
    const at = pair.indexOf('=');
    // By position: text without `=` can be a value, even a secret, typed without its name.
    if (at === -1)
      throw new UsageError(`--${flag} takes ${form}; number ${String(index + 1)} has no '='.`);
    const key = pair.slice(0, at);
    if (pairs.has(key)) throw new UsageError(`--${flag} names '${key}' twice.`);
    pairs.set(key, pair.slice(at + 1));
  }
  return Object.fromEntries(pairs);
}

/** The text of the file at `path`, relative to `cwd`, or a usage error naming `what` reads it. */
export async function fileText(path: string, cwd: string, what: string): Promise<string> {
  const file = resolve(cwd, path);
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    throw new UsageError(`${what} cannot read '${file}': ${err.code ?? err.message}`);
  }
}

/**
 * A pairs flag's map: its `key=value` pairs, and the `key=path` pairs of its `files` flag
 * with each file's exact content as the value. A key given by both is a usage error.
 */
export async function pairsValue(
  input: CliInputFlag<'pairs'>,
  flag: string,
  values: unknown,
  files: unknown,
  cwd: string
): Promise<Record<string, string>> {
  const pairs = values === undefined ? {} : pairsOf({ flag, value: input.value }, values);
  if (files === undefined || input.files === undefined) return pairs;
  const filesFlag = input.files.flag;
  const entries = Object.entries(pairs);
  for (const [key, path] of Object.entries(pairsOf(input.files, files))) {
    if (Object.hasOwn(pairs, key))
      throw new UsageError(`'${key}' is given by both --${flag} and --${filesFlag}: give it once.`);
    entries.push([key, await fileText(path, cwd, `--${filesFlag} ${key}`)]);
  }
  return Object.fromEntries(entries);
}
