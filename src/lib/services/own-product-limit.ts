import type { Prisma } from '@prisma/client';

// The hourly limit of saves of «My products» (AGE-2090, FR-5). It is counted in the table
// own_product_saves by the transaction of the save itself: a unit is there exactly when the change
// is committed, and no second store can disagree. The clock is that of the database; the column has
// no time zone, so UTC is written out.

export const SAVES_PER_HOUR = 60;

/** Thrown to roll the save back: nothing of it is kept, the unit neither. */
export class HourlyLimitReached extends Error {
  constructor(readonly resetAt: number) {
    super('The hourly limit of saves is reached');
  }
}

/**
 * Takes one unit, as the last action of the transaction of a save. One statement drops the times
 * that left the hour, adds this one and refuses when 60 are still inside.
 */
export async function countSave(tx: Prisma.TransactionClient, userId: string) {
  const counted = await tx.$executeRaw`
    INSERT INTO own_product_saves AS saves ("userId", "savedAt")
    VALUES (${userId}, ARRAY[clock_timestamp() AT TIME ZONE 'UTC']::timestamp(3)[])
    ON CONFLICT ("userId") DO UPDATE SET "savedAt" = ARRAY(
        SELECT t FROM unnest(saves."savedAt") AS t
        WHERE t > EXCLUDED."savedAt"[1] - interval '1 hour' ORDER BY t
      ) || EXCLUDED."savedAt"
    WHERE (
      SELECT count(*) FROM unnest(saves."savedAt") AS t
      WHERE t > EXCLUDED."savedAt"[1] - interval '1 hour'
    ) < ${SAVES_PER_HOUR}`;
  if (counted > 0) return;

  // When the oldest of them leaves the hour, counted by the same clock.
  const [{ seconds }] = await tx.$queryRaw<{ seconds: number | null }[]>`
    SELECT extract(epoch FROM
        min(t) + interval '1 hour' - (clock_timestamp() AT TIME ZONE 'UTC'))::float8 AS seconds
    FROM own_product_saves saves, unnest(saves."savedAt") AS t
    WHERE saves."userId" = ${userId}
      AND t > (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 hour'`;
  throw new HourlyLimitReached(Date.now() + (seconds ?? 0) * 1000);
}
