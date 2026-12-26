import type { PrismaClient } from '@prisma/client';
import { requireOwnDatabase } from './own-database';

// Support for database tests that make picture calls (AGE-2098), in a database that the file has made.

type Db = Pick<PrismaClient, '$transaction'>;

/**
 * Empties the account of paid AI. Its triggers refuse that for everybody, so they are off in this one
 * transaction; the user of the connection is a superuser.
 */
export const emptyPictureAccount = (db: Db) =>
  db.$transaction(async (tx) => {
    await requireOwnDatabase(tx);
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
    await tx.$executeRaw`TRUNCATE image_ai_calls, personal_emoji_attempts, personal_emoji_drafts,
      personal_emojis, ai_monthly_budgets`;
    await tx.$executeRaw`UPDATE image_ai_call_place SET "callId" = NULL, "expiresAt" = NULL`;
  });

/** Paid AI is allowed in this database and pictures are accepted, as some time after `open`. */
export async function acceptPictures(db: Pick<PrismaClient, '$executeRaw' | '$queryRaw'>) {
  await requireOwnDatabase(db);
  await db.$executeRaw`
    INSERT INTO image_ai_call_place (id, fenced, "acceptFrom", "openedFor")
    VALUES (1, true, now() AT TIME ZONE 'UTC' - interval '1 minute', ai_database_identity())
    ON CONFLICT (id) DO UPDATE SET fenced = true, "acceptFrom" = EXCLUDED."acceptFrom",
      "openedFor" = EXCLUDED."openedFor"`;
}
