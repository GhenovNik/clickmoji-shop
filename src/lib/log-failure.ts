/**
 * Writes down a failure without its text. The message of a database error can quote the refused row
 * and the values of the query, and so the token of an own photo or the photo itself (AGE-2111).
 *
 * Anything can be thrown, so a name and a code are written only when they look like the name of a
 * class and like a code. A token has 43 characters of any kind and fits neither. A fixed word stands
 * for everything else. An object that refuses to be read is a failure like any other.
 */
const CLASS_NAME = /^[A-Z][A-Za-z]{0,39}$/;
// P2002, 23514 (PostgreSQL), ECONNREFUSED, ERR_JWE_DECRYPTION_FAILED
const CODE = /^(?:[0-9A-Z]{5}|[A-Z][A-Z0-9_]{0,39})$/;
// user.update, $queryRaw, RemoteExecutor
const TARGET = /^(?:[A-Za-z]{1,40}\.)?\$?[A-Za-z]{1,40}$/;

const matching = <T>(value: unknown, format: RegExp, otherwise: T) =>
  typeof value === 'string' && format.test(value) ? value : otherwise;

/** The name of the class of an error, or `UnknownError`. */
export function safeErrorName(error: unknown): string {
  try {
    return matching(error instanceof Error && error.name, CLASS_NAME, 'UnknownError');
  } catch {
    return 'UnknownError';
  }
}

/** The code of an error, `UnknownCode` for one that does not look like a code, or nothing. */
export function safeErrorCode(error: unknown): string | undefined {
  try {
    const code = (error as { code?: unknown } | null | undefined)?.code;
    return code === undefined ? undefined : matching(code, CODE, 'UnknownCode');
  } catch {
    return 'UnknownCode';
  }
}

/** The call that Prisma names in its events, or `unknown`. */
export const safeTarget = (target: unknown): string => matching(target, TARGET, 'unknown');

export function logFailure(what: string, error: unknown): void {
  console.error(what, { errorName: safeErrorName(error), code: safeErrorCode(error) });
}

/** Writes the failure down and gives an error to throw instead, with nothing but our own words. */
export function hiddenFailure(what: string, error: unknown): Error {
  logFailure(`${what}:`, error);
  return new Error(what);
}

/**
 * For a query whose error leaves our code. Next prints all of what it catches, and NextAuth also puts
 * the text into the address of its error page (AGE-2098).
 */
export async function hideFailure<T>(what: string, run: () => PromiseLike<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw hiddenFailure(what, error);
  }
}
