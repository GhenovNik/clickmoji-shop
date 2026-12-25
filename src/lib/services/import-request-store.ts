import { createHash } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import type { ImportPart } from '@/lib/import-lines';
import { IMPORT_REQUEST_TTL_MS, type ImportReport } from '@/lib/import-request';
import { FamilyError } from '@/lib/family/errors';
import { prisma } from '@/lib/prisma';
import type { ParsedShoppingListProduct } from '@/lib/services/ai-products';

// What each step of the text import has already done (AGE-1979, FR-10). The table decides, so every
// server instance gives the same answer:
// - a row exists only together with the items and products its write has added;
// - the parse is paid for by the one copy that has set `parseStartedAt`, which is never cleared.
//
// The window may make the id of a step with a clock that is wrong by up to the TTL in either
// direction, so a row lives twice the TTL: it is there for as long as its id is accepted.
const ROW_MS = 2 * IMPORT_REQUEST_TTL_MS;
// One press in the window stores about 1 KB. The bytes are a soft threshold for a new step: nothing
// is reserved, so the steps accepted before may still take the user above it.
export const MAX_LIVE_IMPORTS_PER_USER = 1_000;
export const MAX_LIVE_IMPORT_BYTES_PER_USER = 16 * 1024 * 1024;
const CLEANUP_BATCH = 100;

export type ImportStep = { userId: string; requestId: string; fingerprint: string };
export type WrittenLines = { report: ImportReport; waiting: number[] };
export type SavedParse = { products: ParsedShoppingListProduct[]; shownIds: string[] };
// A missing parse after a claim does not prove failure: its owner may still be working.
type ParseOutcome = SavedParse | { failed: true };
export type StoredStep = {
  written: WrittenLines;
  parseStarted: boolean;
  parse: ParseOutcome | null;
  response: object | null;
  /** This copy has just written the step itself. */
  ownWrite?: true;
};

/** The id was already used for another list, text or choice. */
export class ImportReusedError extends Error {}

/**
 * Covers everything the server acts on; `lines` are the parsed lines with their choices. `target` is
 * the id of a personal list, or everything that decides whether another kind of list is the same one.
 */
export function importFingerprint(
  target: string | (string | number)[],
  lines: Array<{ line: Pick<ImportPart, 'text' | 'whole' | 'shared'>; choice?: unknown }>
): string {
  const content = [
    target,
    lines.map(({ line, choice }) => [
      line.text,
      choice ?? null,
      // A product that shares its line depends on all of it.
      ...(line.shared ? [line.whole] : []),
    ]),
  ];
  return createHash('sha256').update(JSON.stringify(content)).digest('hex');
}

const keyOf = ({ userId, requestId }: ImportStep) => ({ userId, requestId });
const asJson = (value: object) => value as Prisma.InputJsonObject;

export async function readImportStep(
  step: ImportStep,
  db: Pick<PrismaClient, 'importRequest'> = prisma
): Promise<StoredStep | null> {
  const row = await db.importRequest.findUnique({ where: { userId_requestId: keyOf(step) } });
  if (!row) return null;
  if (row.fingerprint !== step.fingerprint) throw new ImportReusedError();
  return {
    written: row.written as unknown as WrittenLines,
    parseStarted: row.parseStartedAt !== null,
    parse: row.parse as unknown as ParseOutcome | null,
    response: row.response as object | null,
  };
}

/** When the next stored step expires, if the user has too many of them for a new one. */
export async function importStorageFullUntil(userId: string): Promise<number | null> {
  const now = new Date();
  // pg_column_size takes the size of a large value from its header and does not read the value.
  const [used] = await prisma.$queryRaw<Array<{ steps: bigint; bytes: bigint; next: Date | null }>>`
    SELECT COUNT(*) AS steps, MIN("expiresAt") AS next,
      COALESCE(SUM(COALESCE(pg_column_size(written), 0) + COALESCE(pg_column_size(parse), 0)
        + COALESCE(pg_column_size(response), 0)), 0)::bigint AS bytes
    FROM import_requests WHERE "userId" = ${userId} AND "expiresAt" > ${now}`;
  const full =
    used.steps >= MAX_LIVE_IMPORTS_PER_USER || used.bytes >= MAX_LIVE_IMPORT_BYTES_PER_USER;
  return full && used.next ? used.next.getTime() : null;
}

/**
 * Takes the step for this transaction. A concurrent copy waits here for the one that came first:
 * after its commit it gets false, after its rollback it writes itself.
 */
export async function beginImportWrite(tx: Prisma.TransactionClient, step: ImportStep) {
  const { count } = await tx.importRequest.createMany({
    data: [{ ...step, expiresAt: new Date(Date.now() + ROW_MS) }],
    skipDuplicates: true,
  });
  return count === 1;
}

/** What the copy that came first has done, for a transaction that `beginImportWrite` refused. */
export async function earlierImportWrite(
  tx: Prisma.TransactionClient,
  step: ImportStep
): Promise<StoredStep> {
  const earlier = await readImportStep(step, tx);
  if (!earlier) throw new Error('The import step has disappeared');
  return earlier;
}

/** The last statement of the transaction that has added everything in `written`. */
export async function finishImportWrite(
  tx: Prisma.TransactionClient,
  step: ImportStep,
  written: WrittenLines
): Promise<StoredStep> {
  await tx.importRequest.update({
    where: { userId_requestId: keyOf(step) },
    data: { written: asJson(written) },
  });
  return { written, parseStarted: false, parse: null, response: null, ownWrite: true };
}

/** Another copy of the step has started the parse. */
export class ParseTakenError extends Error {}

/**
 * Takes the right to call the provider, for exactly one caller of a step. `allow` asks the last
 * limit and refuses by throwing, which leaves the step unclaimed. A concurrent copy waits here, so
 * it never asks the limit for a step that is already claimed. The transaction ends before the call.
 */
export async function claimParse(step: ImportStep, allow: () => Promise<void>) {
  await prisma.$transaction(
    async (tx) => {
      const { count } = await tx.importRequest.updateMany({
        where: { ...keyOf(step), parseStartedAt: null },
        data: { parseStartedAt: new Date() },
      });
      if (count === 0) throw new ParseTakenError();
      await allow();
    },
    // The limit waits for Redis up to a second, and copies wait for each other.
    { timeout: 10_000, maxWait: 10_000 }
  );
}

/** Runs one save, perhaps in a transaction that first proves something; it refuses by throwing. */
export type SaveGuard = (
  save: (db: Pick<Prisma.TransactionClient, 'importRequest'>) => Promise<boolean>
) => Promise<boolean>;

/**
 * Saving may fail: the person still gets the result, and a repeat reports it as unknown. Only the
 * refusal of a family is thrown, because then the result is not theirs to get.
 */
async function save(
  step: ImportStep,
  data: Prisma.ImportRequestUpdateManyMutationInput,
  guard: SaveGuard = (run) => run(prisma)
) {
  try {
    return await guard(
      async (db) => (await db.importRequest.updateMany({ where: keyOf(step), data })).count === 1
    );
  } catch (error) {
    if (error instanceof FamilyError) throw error;
    console.error('Import step could not be saved');
    return false;
  }
}
export const saveParse = (step: ImportStep, parse: ParseOutcome) =>
  save(step, { parse: asJson(parse) });
export const saveResponse = (step: ImportStep, response: object, guard?: SaveGuard) =>
  save(step, { response: asJson(response) }, guard);

/** A small batch, without waiting for rows that another import is deleting. */
export async function deleteExpiredImportSteps() {
  try {
    await prisma.$executeRaw`
      DELETE FROM import_requests WHERE ("userId", "requestId") IN (
        SELECT "userId", "requestId" FROM import_requests WHERE "expiresAt" < ${new Date()}
        ORDER BY "expiresAt" LIMIT ${CLEANUP_BATCH} FOR UPDATE SKIP LOCKED)`;
  } catch {
    console.error('Expired import steps could not be deleted');
  }
}
