/**
 * PostgreSQL refuses text that is not a uuid where its uuid `id` column is compared, with
 * SQLSTATE 22P02 (invalid_text_representation). In a lookup whose only input is the id, that
 * means nothing has the id, as SQLite answers it; any other failure still throws.
 */
export function isNotAUuid(error: unknown): boolean {
  return (error as { code?: unknown }).code === '22P02';
}
