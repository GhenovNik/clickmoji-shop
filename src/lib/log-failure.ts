/**
 * Writes down a failure without its text. The message of a database error can quote the refused row
 * and the values of the query, and so the token of an own photo or the photo itself (AGE-2111).
 */
export function logFailure(what: string, error: unknown): void {
  console.error(what, {
    errorName: error instanceof Error ? error.name : 'UnknownError',
    code: (error as { code?: unknown } | null | undefined)?.code,
  });
}
