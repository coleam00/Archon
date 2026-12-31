import { CommandRefused, printRefusal } from '../utils/print-refusal';

/**
 * Ends `call`, a command run in this process, as the CLI's error handler does: a refusal it
 * throws is printed, and its exit code returned. Any other failure is rethrown.
 */
export async function answered<T>(call: Promise<T>, json = true): Promise<T | number> {
  try {
    return await call;
  } catch (error) {
    if (!(error instanceof CommandRefused)) throw error;
    return await printRefusal(error.refusal, json, error.print);
  }
}
