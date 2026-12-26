import type { PrismaClient } from '@prisma/client';
import { logFailure } from '../../src/lib/log-failure';
import { OperatorError, withoutDatabaseUrl } from '../../src/lib/operator-error';

// The beginning and the end of a script that uses the database (AGE-2098). An error of Prisma, its
// adapter or pg never shows its text, wherever it comes from: the creation of the client, a query
// or the disconnection. pg also throws a plain `Error`, so its class does not tell it from ours.

let opening = false;
const opened = new Set<PrismaClient>();

/** Prisma is loaded here, so a script that stops at its arguments needs no generated client. */
export async function openDatabase(url?: string): Promise<PrismaClient> {
  opening = true;
  const { PrismaClient } = await import('@prisma/client');
  const { createPrismaPgAdapter } = await import('../../src/lib/prisma-adapter');
  const client = new PrismaClient({ adapter: createPrismaPgAdapter(url) });
  opened.add(client);
  return client;
}

/** Closes the client. A refusal is written down and never takes the place of an earlier one. */
export async function closeDatabase(what: string, client: PrismaClient | null | undefined) {
  if (!client) return;
  opened.delete(client);
  try {
    await client.$disconnect();
  } catch (error) {
    logFailure(`${what} (disconnection)`, error);
    process.exitCode ||= 1;
  }
}

/**
 * Prints the words of an error only when they are ours: an `OperatorError`, or anything thrown before
 * `openDatabase` was called (the arguments and the files of the operator).
 */
export function reportFailure(what: string, error: unknown, otherwise = logFailure) {
  if (error instanceof OperatorError) console.error(what, withoutDatabaseUrl(error.message));
  else if (!opening && error instanceof Error) {
    console.error(what, withoutDatabaseUrl(error.message));
  } else otherwise(what, error);
}

/** Runs the script, reports its failure, then closes what it opened. A failure ends with code 1. */
export async function runDatabaseScript(
  what: string,
  main: () => Promise<void>,
  otherwise?: (what: string, error: unknown) => void
) {
  try {
    await main();
  } catch (error) {
    reportFailure(what, error, otherwise);
    process.exitCode = 1;
  }
  for (const client of [...opened]) await closeDatabase(what, client);
}
