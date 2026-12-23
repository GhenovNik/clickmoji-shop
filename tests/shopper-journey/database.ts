import { Client } from 'pg';

/** Reads the database of the run; the scenario never writes to it. */
export async function read<Row extends object>(sql: string, values: unknown[]): Promise<Row[]> {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query('SET default_transaction_read_only = on');
    return (await client.query<Row>(sql, values)).rows;
  } finally {
    await client.end();
  }
}

export type StoredItem = {
  productId: string;
  variantId: string | null;
  isPurchased: boolean;
};

/** Items of one list of one user, with the variant only when it belongs to the product. */
export function readListItems(userId: string, listId: string) {
  return read<StoredItem>(
    `SELECT i."productId", v.id AS "variantId", i."isPurchased" AND i."purchasedAt" IS NOT NULL AS "isPurchased"
       FROM items i JOIN lists l ON l.id = i."listId"
       LEFT JOIN product_variants v ON v.id = i."variantId" AND v."productId" = i."productId"
      WHERE l."userId" = $1 AND l.id = $2`,
    [userId, listId]
  );
}

export function readAccount(email: string) {
  return read<{ id: string; isGuest: boolean; role: string }>(
    `SELECT id, "isGuest", role FROM users WHERE email = $1`,
    [email]
  );
}

/** Every list of the user with the number of items in it. */
export function readLists(userId: string) {
  return read<{ id: string; name: string; items: number }>(
    `SELECT l.id, l.name, count(i.id)::int AS items
       FROM lists l LEFT JOIN items i ON i."listId" = l.id
      WHERE l."userId" = $1 GROUP BY l.id`,
    [userId]
  );
}

export type HistoryRow = StoredItem & {
  historyId: string;
  listId: string;
  listName: string;
  productName: string;
  variantName: string | null;
};

/** Every history snapshot of the user, one row per item. */
export function readHistory(userId: string) {
  return read<HistoryRow>(
    `SELECT h.id AS "historyId", h."listId", h."listName", i."productId", v.id AS "variantId",
            i."productName", i."variantName", i."isPurchased"
       FROM list_histories h LEFT JOIN list_history_items i ON i."historyId" = h.id
       LEFT JOIN product_variants v ON v.id = i."variantId" AND v."productId" = i."productId"
      WHERE h."userId" = $1`,
    [userId]
  );
}
