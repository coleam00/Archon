/**
 * An operation's input as its command gives it: its flags, a secret from standard input, or the
 * whole of it as JSON from `--data-file`.
 */
import { resolve } from 'node:path';
import {
  parseOperationInput,
  type AnyOperation,
  type CliAddress,
  type CliInputFlag,
} from '@archon/core/operations/operation';
import { inputFlagName } from '../args';
import {
  inputFlagSpec,
  missingFlags,
  operationUsage,
  secretInput,
} from '../routes/operator-operations';
import { pairsValue, wholeNumber } from '../utils/command-flags';
import { fileText, readDataFile, UsageError } from '../utils/data-file';
import { readSecretInput } from '../utils/read-secret';
import type { OperationFlags } from './operator-operations';

/**
 * A flag's value as its input key takes it: a path flag's relative path resolved against
 * `cwd` (one starting with `~` is left for the operation to expand), and an integer flag's
 * text as a whole number, whose range is the operation's input schema's to say.
 */
function flagValue(key: string, input: CliInputFlag, value: unknown, cwd: string): unknown {
  if (typeof value !== 'string') return value;
  if (input.kind === 'path') return value.startsWith('~') ? value : resolve(cwd, value);
  return input.kind === 'integer' ? wholeNumber(inputFlagSpec(key, input), value) : value;
}

/** A document flag's file, read as YAML (JSON is YAML too); an empty file is an empty one. */
async function documentValue(flag: string, path: string, cwd: string): Promise<unknown> {
  const text = await fileText(path, cwd, `--${flag}`);
  try {
    return Bun.YAML.parse(text) ?? {};
  } catch (error) {
    throw new UsageError(`--${flag} is not YAML or JSON: ${(error as Error).message}`);
  }
}

/** The value of input `key` from its flags, or undefined when none of them is given. */
async function inputValue(
  key: string,
  input: CliInputFlag,
  flags: OperationFlags,
  cwd: string
): Promise<unknown> {
  const flag = inputFlagName(key, input);
  const value = flags[flag];
  const files = input.files !== undefined ? flags[input.files.flag] : undefined;
  if (value === undefined && files === undefined) return undefined;
  if (input.kind === 'pairs') return pairsValue(input, flag, value, files, cwd);
  if (input.kind === 'document' && typeof value === 'string')
    return documentValue(flag, value, cwd);
  return flagValue(key, input, value, cwd);
}

/**
 * The input a call's flags gave. A flag left out is a usage error naming it, even beside a
 * malformed value. Any other input the schema refuses goes on to the operation, which answers
 * `input_invalid`.
 */
function flagInput(operation: AnyOperation, raw: Record<string, unknown>): Record<string, unknown> {
  const parsed = parseOperationInput(operation, raw);
  const missing = parsed.ok ? undefined : missingFlags(operation.cli, parsed.missing);
  if (missing === undefined) return raw;
  throw new UsageError(`${missing}\n${operationUsage(operation.cli)}`);
}

/**
 * `given`, the input a call's flags gave, with the secret the operation takes, if any. Call it
 * only once the flags are complete, so a call that leaves one out is not left waiting on input.
 */
async function withSecret(
  cli: CliAddress,
  given: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const secret = secretInput(cli);
  if (secret === undefined) return given;
  const value = await readSecretInput(`${secret.input.description}:`);
  if (value === null)
    throw new UsageError(`No ${secret.key} on standard input.\n${operationUsage(cli)}`);
  return { ...given, [secret.key]: value };
}

/**
 * The operation's input: its input flags, each filling the key it is named for, and a secret
 * from standard input; or `--data-file`, which carries all of it, never both. This checks the
 * flags' syntax and that none is left out (`flagInput`); the operation's input schema validates
 * every value, and all of the JSON.
 */
export async function readInput(
  operation: AnyOperation,
  flags: OperationFlags,
  cwd: string
): Promise<unknown> {
  const given: [string, unknown][] = [];
  for (const [key, flag] of Object.entries(operation.cli.input)) {
    const value = flag === undefined ? undefined : await inputValue(key, flag, flags, cwd);
    if (value !== undefined) given.push([key, value]);
  }
  const dataFile = flags['data-file'];
  if (typeof dataFile !== 'string')
    return withSecret(operation.cli, flagInput(operation, Object.fromEntries(given)));
  if (given.length > 0)
    throw new UsageError('Pass the input as flags or with --data-file, not both.');
  const source = await readDataFile(dataFile, cwd);
  try {
    return JSON.parse(source) as unknown;
  } catch {
    // The parser's message quotes a part of the text, and a node can pass its own output here.
    throw new UsageError(`--data-file is not JSON: ${String(source.length)} characters read`);
  }
}
