/**
 * A refusal in words of our own, for the person who runs a script. Its text may be printed, so the
 * text of a caught error never goes into it. Every other error can come from Prisma or pg, whose
 * text can quote a row (AGE-2098); of those only the class and the code are printed.
 */
export class OperatorError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'OperatorError';
  }
}

/** The words of an operator can repeat an argument, and an argument can be the address by mistake. */
export function withoutDatabaseUrl(message: string): string {
  return message.replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted-database-url]');
}
