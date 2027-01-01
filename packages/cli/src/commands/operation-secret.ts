/** The secret an operation takes, which the CLI reads from standard input and no flag carries. */
import type { CliAddress } from '@archon/core/operations/operation';
import { operationUsage, secretInput } from '../routes/operator-operations';
import { UsageError } from '../utils/data-file';
import { readSecretInput } from '../utils/read-secret';

/**
 * `given`, the input a call's flags gave, with the secret the operation takes, if any. Call it
 * only once the flags are complete, so a call that leaves one out is not left waiting on input.
 */
export async function withSecret(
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
